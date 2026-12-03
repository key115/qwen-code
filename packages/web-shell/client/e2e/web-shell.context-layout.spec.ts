import { expect, test } from '@playwright/test';
import type { DaemonSessionContextUsageStatus } from '@qwen-code/sdk/daemon';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
} from './utils/mockDaemon';

// 【補足】このファイルの役割: 入力欄（composer）まわりの「コンテキスト使用率」表示と、その詳細表示の
// レイアウト・配色・キーボード操作を、ライト/ダークの両テーマで通しで検証する長い E2E テスト。
// 検証する主な対象:
// - 入力欄の枠線色: 入力欄内のボタン（モード/モデル/追加メニュー）にフォーカスがある間は強調色になる。
// - ツールバー右側の使用率リング（[data-web-shell-context-usage]）と「60.0%」表示。狭い幅では % 表示を隠す。
// - リングのツールチップ（ポップオーバー）、`/context` コマンドでトランスクリプトに出る詳細カード、
//   右パネルに開く詳細パネル（カテゴリごとに折りたたみ可能）。
// - 使用率が 61% で warning、81% 以上で error の色に変わること。100% 超は「>100%」と表示すること。
// 使用率はデーモンからのメッセージに付く _meta.usage.inputTokens と、モデルの contextLimit（100,000）から
// クライアント側で計算される。/context-usage API はツールチップ表示では呼ばれず、`/context` 実行時だけ呼ばれる。

for (const theme of ['light', 'dark']) {
  test(`@smoke context details stay readable and keyboard accessible in ${theme}`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const scenario = createWebShellDaemonScenario({
      state: {
        models: {
          currentModelId: 'qwen-test',
          availableModels: [
            { modelId: 'qwen-test', name: 'Qwen Test', contextLimit: 100_000 },
          ],
        },
      },
    });
    const daemon = await installMockDaemon(page, scenario, {
      baseURL: String(testInfo.project.use.baseURL),
    });
    const longName =
      'mcp__github__create_repository_issue_with_detailed_context';
    const status: DaemonSessionContextUsageStatus = {
      v: 1,
      sessionId: scenario.sessionId,
      workspaceCwd: scenario.workspaceCwd,
      formattedText: '',
      usage: {
        modelName: 'test-model-with-a-long-context-window-name',
        totalTokens: 60_000,
        contextWindowSize: 100_000,
        breakdown: {
          systemPrompt: 10_000,
          builtinTools: 10_000,
          mcpTools: 5_000,
          memoryFiles: 5_000,
          skills: 10_000,
          messages: 20_000,
          freeSpace: 30_000,
          autocompactBuffer: 10_000,
        },
        builtinTools: [
          { name: 'read_file', tokens: 3_000 },
          { name: 'run_shell_command', tokens: 7_000 },
        ],
        mcpTools: [{ name: longName, tokens: 5_000 }],
        memoryFiles: [
          { path: '/workspace/a/long/project/path/QWEN.md', tokens: 5_000 },
        ],
        skills: [
          { name: 'review', tokens: 5_000, loaded: true, bodyTokens: 5_000 },
        ],
        showDetails: true,
        isEstimated: true,
      },
    };
    // 【補足】/session/:id/context-usage への要求を横取りし、?detail=true だったかどうかを記録する。
    // 後で「ツールチップやホバーでは API を呼ばない（[]）」「/context detail で 1 回だけ detail=true で呼ぶ」を確認する。
    const contextRequests: boolean[] = [];
    await page.route(/\/session\/[^/]+\/context-usage(?:\?|$)/, (route) => {
      const detail =
        new URL(route.request().url()).searchParams.get('detail') === 'true';
      contextRequests.push(detail);
      return route.fulfill({
        json: { ...status, usage: { ...status.usage, showDetails: detail } },
      });
    });
    await page.goto(`/session/${scenario.sessionId}?theme=${theme}`);
    await daemon.sse.waitForConnection(scenario.sessionId);
    await daemon.sendEvent(
      replayCompleteEvent({ sessionId: scenario.sessionId }),
    );
    await expect(page.getByText('Loading...')).toHaveCount(0);
    // 【補足】空のアシスタントメッセージ片に usage.inputTokens=60,000 を載せて送り、使用率を 60% にする。
    await daemon.sendEvent({
      id: 20,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: '' },
          _meta: { usage: { inputTokens: 60_000 } },
        },
      },
    });
    const surface = page.locator('[data-web-shell-composer-surface]');
    const composer = page.locator('[data-web-shell-composer-content]');
    const focusColor =
      theme === 'dark' ? 'rgb(74, 158, 255)' : 'rgb(11, 102, 195)';
    const restingColor =
      theme === 'dark' ? 'rgb(42, 45, 52)' : 'rgb(212, 215, 226)';
    // 【補足】入力欄の枠線色の検証:
    // 1. どこにもフォーカスが無いときは通常色（restingColor）。
    // 2. モード/モデル/追加メニューの各ボタンにフォーカスすると強調色（focusColor）。
    //    Enter でメニューを開き（aria-expanded=true）、Escape で閉じてもボタンにフォーカスが戻り、強調色のまま。
    // `as HTMLElement | null` は型アサーション。document.activeElement は Element 型なので blur() を呼ぶために絞っている。
    await page.evaluate(() =>
      (document.activeElement as HTMLElement | null)?.blur(),
    );
    await expect(composer).toHaveCSS('border-top-color', restingColor);
    for (const trigger of [
      page.locator('[data-web-shell-mode-button]'),
      page.locator('[data-web-shell-model-button]'),
      page.getByTestId('composer-add-menu-trigger'),
    ]) {
      await trigger.focus();
      await expect(composer).toHaveCSS('border-top-color', focusColor);
      await trigger.press('Enter');
      await expect(trigger).toHaveAttribute('aria-expanded', 'true');
      await expect(composer).toHaveCSS('border-top-color', focusColor);
      await page.keyboard.press('Escape');
      await expect(trigger).toHaveAttribute('aria-expanded', 'false');
      await expect(trigger).toBeFocused();
      await expect(composer).toHaveCSS('border-top-color', focusColor);
    }
    await page.evaluate(() =>
      (document.activeElement as HTMLElement | null)?.blur(),
    );
    await expect(composer).toHaveCSS('border-top-color', restingColor);
    // 【補足】'@' を入力するとファイル参照（@ メンション）パネルが開く。パネル内の検索欄にフォーカスが移り、
    // フォーカスが入力欄（surface）の外に出ても、パネルは入力欄の一部とみなして枠線は強調色のままにする。
    // 入力を全消去するとパネルが閉じ、フォーカスを外すと通常色に戻る。
    const editor = surface.locator('.cm-content[contenteditable="true"]');
    await editor.focus();
    await page.keyboard.insertText('@');
    const references = page.locator('[data-at-mention-panel]');
    await expect(references).toBeVisible();
    await page.keyboard.press('Enter');
    const referenceSearch = references.getByRole('textbox', { name: 'Search' });
    await expect(referenceSearch).toBeFocused();
    await referenceSearch.fill('package');
    await expect
      .poll(() =>
        surface.evaluate((element) => element.contains(document.activeElement)),
      )
      .toBe(false);
    await expect(composer).toHaveCSS('border-top-color', focusColor);
    await editor.focus();
    await page.keyboard.press('ControlOrMeta+A');
    await page.keyboard.press('Backspace');
    await expect(references).toHaveCount(0);
    await page.evaluate(() =>
      (document.activeElement as HTMLElement | null)?.blur(),
    );
    await expect(composer).toHaveCSS('border-top-color', restingColor);
    const usage = page.locator('[data-web-shell-context-usage]');
    const percentage = usage.getByText('60.0%', { exact: true });
    const secondaryColor =
      theme === 'dark' ? 'rgb(160, 160, 160)' : 'rgb(95, 98, 89)';
    const errorColor =
      theme === 'dark' ? 'rgb(252, 129, 129)' : 'rgb(192, 54, 44)';
    await expect(percentage).toBeVisible();
    await expect(percentage).toHaveCSS('color', secondaryColor);
    // 【補足】入力欄の幅を 520px / 521px に強制して境界値を検証する。520px 以下では「60.0%」を隠し、
    // 521px では表示する。どちらの幅でも送信ボタンが入力欄からはみ出さず、ツールバー左側が横スクロールせず、
    // モデルボタンの中心が他の要素に覆われていない（elementFromPoint で最前面の要素を確認）こと。
    for (const width of [520, 521]) {
      await surface.evaluate((element, width) => {
        (element as HTMLElement).style.width = `${width}px`;
      }, width);
      if (width === 520) await expect(percentage).toBeHidden();
      else await expect(percentage).toBeVisible();
      await expect(
        page.locator('[data-web-shell-composer-submit]'),
      ).toBeInViewport();
      const [surfaceBox, sendBox] = await Promise.all([
        surface.boundingBox(),
        page.locator('[data-web-shell-composer-submit]').boundingBox(),
      ]);
      expect(sendBox!.x + sendBox!.width).toBeLessThanOrEqual(
        surfaceBox!.x + surfaceBox!.width,
      );
      const left = surface.locator('[class*="toolbarLeft"]');
      await expect
        .poll(() =>
          left.evaluate(
            (element) => element.scrollWidth <= element.clientWidth + 1,
          ),
        )
        .toBe(true);
      const model = surface.locator('[data-web-shell-model-button]');
      await expect
        .poll(() =>
          model.evaluate((element) => {
            const { x, y, width, height } = element.getBoundingClientRect();
            return element.contains(
              document.elementFromPoint(x + width / 2, y + height / 2),
            );
          }),
        )
        .toBe(true);
    }
    // 【補足】850px まで広げると「Ultra wide」（超ワイド表示切替）ボタンが現れても、ツールバーがはみ出さないこと。
    // その後、ビューポート 500px では % 表示を隠すがリング自体は残り、aria-label で使用率を読み上げられること。
    await surface.evaluate((element) => {
      (element as HTMLElement).style.width = '850px';
    });
    await expect(
      page.getByRole('button', { name: 'Ultra wide', exact: true }),
    ).toBeVisible();
    const expandedToolbar = surface.locator('[class*="toolbarLeft"]');
    await expect
      .poll(() =>
        expandedToolbar.evaluate(
          (element) => element.scrollWidth <= element.clientWidth + 1,
        ),
      )
      .toBe(true);
    await surface.evaluate((element) =>
      (element as HTMLElement).style.removeProperty('width'),
    );
    await page.setViewportSize({ width: 500, height: 900 });
    await expect(percentage).toBeHidden();
    await expect(usage).toBeVisible();
    await expect(usage).toHaveAttribute('aria-label', '60.0% context used');
    await expect(
      page.locator('[data-web-shell-composer-submit]'),
    ).toBeInViewport();
    await page.setViewportSize({ width: 1440, height: 900 });
    await expect(percentage).toBeVisible();
    // 【補足】リングのツールチップ（ポップオーバー）の検証:
    // - Tab キーでリングにフォーカスするとツールチップが開き、Escape で閉じる（キーボードだけで操作できる）。
    // - ホバーでも開き、使用量/上限/残り（Remaining）の 3 項目（dt 要素）を表示する。
    // - メインの入力欄には詳細パネルがあるので、「会話に内訳を表示」ではなく「View details」ボタンを出す。
    // - ここまで /context-usage API は一度も呼ばれていない（contextRequests が空）。
    const tooltip = page.locator('[data-web-shell-context-popover]');
    await page.getByRole('button', { name: 'Ultra wide', exact: true }).focus();
    await page.keyboard.press('Tab');
    await expect(usage).toBeFocused();
    await expect(tooltip).toBeVisible();
    await expect(tooltip).toContainText('60,000 tokens');
    expect(contextRequests).toEqual([]);
    await page.keyboard.press('Escape');
    await expect(tooltip).toHaveCount(0);
    await page.getByRole('button', { name: 'Ultra wide', exact: true }).focus();
    await page.getByRole('button', { name: 'Ultra wide', exact: true }).hover();
    await usage.hover();
    await expect(tooltip).toContainText('60,000 tokens');
    await expect(tooltip).toContainText('100,000 tokens');
    await expect(tooltip.locator('dt')).toHaveCount(3);
    await expect(tooltip).toContainText('Remaining40,000 tokens');
    for (const label of await tooltip.locator('dt').all()) {
      await expect(label).toHaveCSS('color', secondaryColor);
    }
    // The main composer has a details panel, so the popover points at that
    // instead of advertising a transcript snapshot.
    // （訳）メインの入力欄には詳細パネルがあるため、ポップオーバーはトランスクリプトへのスナップショット表示を
    // 案内するのではなく、そのパネルへ誘導する。
    await expect(tooltip).not.toContainText(
      'Click to view the breakdown in the conversation.',
    );
    await expect(
      tooltip.getByRole('button', { name: 'View details', exact: true }),
    ).toBeVisible();
    expect(contextRequests).toEqual([]);
    await page.screenshot({
      path: testInfo.outputPath(`context-hover-${theme}.png`),
    });
    const history = page.locator('[data-web-shell-message-list]');
    const cards = history.getByRole('group', {
      name: 'Context Usage',
      exact: true,
    });

    // The transcript detail card is still reachable, through the command. It is
    // produced before the panel is ever opened, so the overflow checks below
    // measure a chat column that is not mid-transition.
    //
    // 日本語
    // トランスクリプト上の詳細カードは、コマンド経由で引き続き表示できる。パネルを一度も開く前に生成するので、
    // 以降のはみ出し検査は、レイアウトが遷移途中ではないチャット列で測定できる。
    // 【補足】`/context detail` は API を detail=true で 1 回呼び（contextRequests が [true]）、カードを 1 枚出す。
    // カードでは合計表示、5 つのカテゴリ（details 要素）が開いた状態、アクセシブルネーム、長い MCP ツール名の色、
    // メーター（使用率バー）の塗り幅が 60% であること、幅 1440/700/390px で横にはみ出さないことを確認する。
    await editor.fill('/context detail');
    await page
      .getByRole('button', { name: 'Send message', exact: true })
      .click();
    await expect(cards).toHaveCount(1);
    await expect(
      history.getByRole('region', { name: 'Context Usage', exact: true }),
    ).toHaveCount(0);
    expect(contextRequests).toEqual([true]);
    const detailCard = cards.last();
    await expect(detailCard.locator('[class*="total"]')).toHaveText(
      '60.0k / 100.0k tokens',
    );
    await expect(detailCard.locator('details[open]')).toHaveCount(5);
    await expect(
      detailCard.locator('summary').filter({ hasText: 'Built-in tools' }),
    ).toHaveAccessibleName('Built-in tools 10.0k (10.0%)');
    await expect(
      detailCard
        .locator('summary')
        .filter({ hasText: 'Built-in tools' })
        .locator('[class*="ratio"]'),
    ).toHaveCSS('color', secondaryColor);
    await expect(detailCard.getByText(longName, { exact: true })).toBeVisible();
    await expect(detailCard.getByText(longName, { exact: true })).toHaveCSS(
      'color',
      theme === 'dark' ? 'rgb(103, 133, 255)' : 'rgb(0, 51, 255)',
    );
    const meter = detailCard.locator('[data-web-shell-context-meter]');
    await expect(meter).toBeVisible();
    const track = await meter.boundingBox();
    const filled = await meter.locator('span').first().boundingBox();
    expect(track).not.toBeNull();
    expect(filled).not.toBeNull();
    expect(Math.round((filled!.width / track!.width) * 100)).toBe(60);
    for (const width of [1440, 700, 390]) {
      await page.setViewportSize({ width, height: 1000 });
      expect(
        await detailCard.evaluate(
          (element) => element.scrollWidth - element.clientWidth,
        ),
      ).toBeLessThanOrEqual(1);
    }
    await page.setViewportSize({ width: 1440, height: 1000 });
    await detailCard.scrollIntoViewIfNeeded();
    await page.screenshot({
      path: testInfo.outputPath(`context-transcript-${theme}.png`),
    });
    await page
      .getByRole('button', { name: 'Context Usage', exact: true })
      .click();

    // 【補足】ここからは右パネルに開く詳細パネルの検証:
    // - 折りたたみ可能なカテゴリ（Built-in tools）と単純なカテゴリ（System prompt）のラベルの x 座標が揃う。
    // - summary にフォーカスして Enter で展開、Space で折りたたみ（キーボード操作）。項目はトークン数の多い順。
    // - 全カテゴリを展開すると長い MCP ツール名やスキルの「body loaded」が見える。
    // - パネル幅 280/360/480px でも横にはみ出さず、各行の名前と値が重ならずに同じ高さに並ぶ。
    const panel = page.locator('[class*="panel"][aria-busy]');
    await expect(panel).toContainText('60.0k (60.0%)');
    await panel.locator('details > summary').first().click();
    const tools = panel
      .locator('details details')
      .filter({ hasText: 'Built-in tools' });
    await expect(tools.locator('summary')).toHaveText(
      'Built-in tools 10.0k (10.0%)',
    );
    const plainCategoryLabel = await panel
      .getByText('System prompt', { exact: true })
      .boundingBox();
    const expandableCategoryLabel = await tools
      .getByText('Built-in tools', { exact: true })
      .boundingBox();
    expect(plainCategoryLabel).not.toBeNull();
    expect(expandableCategoryLabel).not.toBeNull();
    expect(expandableCategoryLabel!.x).toBe(plainCategoryLabel!.x);
    await expect(tools.locator('summary [class*="ratio"]')).toHaveCSS(
      'color',
      secondaryColor,
    );
    await expect(
      panel.getByText('run_shell_command', { exact: true }),
    ).toBeHidden();
    await tools.locator('summary').focus();
    await page.keyboard.press('Enter');
    await expect(
      panel.getByText('run_shell_command', { exact: true }),
    ).toBeVisible();
    await expect(tools.locator('[title]')).toHaveText([
      'run_shell_command',
      'read_file',
    ]);
    await page.keyboard.press('Space');
    await expect(
      panel.getByText('run_shell_command', { exact: true }),
    ).toBeHidden();
    for (const summary of await panel
      .locator('details details > summary')
      .all()) {
      await summary.click();
    }
    await expect(panel.getByText(longName, { exact: true })).toBeVisible();
    await expect(panel).toContainText('body loaded');

    const context = panel.locator('[class*="compact"]');
    const rows = context.locator('[class*="detailRow"]');
    await expect(rows).toHaveCount(5);
    for (const width of [280, 360, 480]) {
      await context.evaluate((element, width) => {
        (element as HTMLElement).style.width = `${width}px`;
      }, width);
      expect(
        await context.evaluate(
          (element) => element.scrollWidth - element.clientWidth,
        ),
      ).toBeLessThanOrEqual(1);
      for (const row of await rows.all()) {
        const [name, value] = await Promise.all([
          row.locator('[title]').boundingBox(),
          row.locator(':scope > span').last().boundingBox(),
        ]);
        expect(name!.x + name!.width).toBeLessThanOrEqual(value!.x);
        expect(Math.abs(name!.y - value!.y)).toBeLessThanOrEqual(1);
      }
    }
    await context.evaluate((element) => {
      (element as HTMLElement).style.removeProperty('width');
    });
    await page.screenshot({
      path: testInfo.outputPath(`context-${theme}.png`),
    });
    await page.getByRole('button', { name: 'Toggle right panel' }).click();
    await expect(panel).toBeHidden();
    // 【補足】使用量を 61k（warning）、81k（error）、120k（error、上限超過）に変えて、リングの data-level と色、
    // ツールチップ内の色、`/context` で出るカードの % 表示と色を確認する。
    // status オブジェクトを書き換えているのは、page.route() のハンドラーが毎回この status を返すため。
    // 120k（上限 100k 超え）では「Used」行が '120.0k (>100%)' と赤字・右寄せで表示されること。
    for (const [tokens, level, color] of [
      [
        61_000,
        'warning',
        theme === 'dark' ? 'rgb(236, 201, 75)' : 'rgb(154, 106, 0)',
      ],
      [81_000, 'error', errorColor],
      [120_000, 'error', errorColor],
    ] as const) {
      status.usage.totalTokens = tokens;
      status.usage.breakdown.messages = tokens - 40_000;
      status.usage.breakdown.freeSpace = Math.max(0, 90_000 - tokens);
      await page
        .getByRole('button', { name: 'Ultra wide', exact: true })
        .focus();
      await expect(tooltip).toHaveCount(0);
      await daemon.sendEvent({
        id: tokens,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: '' },
            _meta: { usage: { inputTokens: tokens } },
          },
        },
      });
      await expect(usage.locator('[data-level]')).toHaveAttribute(
        'data-level',
        level,
      );
      await expect(usage.locator('[data-level]')).toHaveCSS('color', color);
      await usage.focus();
      await expect(tooltip.locator('[data-level]')).toHaveCSS(
        'background-color',
        color,
      );
      // The ring opens the panel instead of posting a card, so the transcript
      // reading under test comes from the slash command.
      // （訳）リングをクリックするとカードを投稿するのではなくパネルが開くので、
      // ここで検証するトランスクリプト上の表示はスラッシュコマンドから生成する。
      await editor.fill('/context');
      await page
        .getByRole('button', { name: 'Send message', exact: true })
        .click();
      await expect(tooltip).toHaveCount(0);
      await expect(cards.last().locator('[class*="percentage"]')).toHaveText(
        `${tokens / 1000}.0%`,
      );
      await expect(cards.last().locator('[class*="percentage"]')).toHaveCSS(
        'color',
        color,
      );
      if (tokens > status.usage.contextWindowSize) {
        const usedValue = cards
          .last()
          .locator('[class*="row"]')
          .filter({ has: page.getByText('Used', { exact: true }) })
          .locator('[class*="value"]');
        await expect(usedValue).toHaveText('120.0k (>100%)');
        await expect(usedValue).toHaveCSS('color', errorColor);
        await expect(usedValue).toHaveCSS('text-align', 'right');
      }
    }
  });
}
