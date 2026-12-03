import { expect, test, type Locator, type Page } from '@playwright/test';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  turnCompleteEvent,
  userTextEvent,
} from './utils/mockDaemon';

// 【補足】このファイルの役割: アシスタント返信の下（フッター）にある「コピー」系ボタンの E2E テスト。
// - 「Copy content」: 描画後の見た目どおりのプレーンテキストをコピーする（Markdown 記号は除かれる）。
// - 「Copy Markdown source」: Markdown の原文（## や ** やコードフェンスを含む）をそのままコピーする。
// - Mod（拡張機能）が返信の表示内容を書き換えても、コピーされるのは元の返信内容であることも検証する。
// - ボタンの表示/非表示（opacity）、ツールチップの見た目、キーボード操作（Enter）、アイコンの寸法も確認する。
// - utils/mockDaemon.ts のモックデーモンで会話履歴を流し、クリップボードは実ブラウザの API で読み取る。

// 【補足】ボタンにマウスを乗せてツールチップを出すヘルパー。
// いったん左上 (0,0) にマウスを逃がしてツールチップが消えたことを確認してから、ボタン中心へ 12 段階で移動する。
// 前のツールチップが残ったまま次の検証をしてしまうのを防ぐため。
async function hoverAction(page: Page, button: Locator) {
  await page.mouse.move(0, 0, { steps: 12 });
  await expect(page.getByRole('tooltip')).toHaveCount(0);
  const box = (await button.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, {
    steps: 12,
  });
}

// 【補足】content は Markdown 原文、plainContent はそれを描画した後の見た目のテキスト（期待値）。
// 見出し記号・強調記号・リンク URL・コードフェンスが取り除かれている点が違う。
const plainContent =
  'Markdown example\nCopy formatted text and a link.\nFirst item\nSecond item\nconst answer = 42;';

const content =
  '## Markdown example\n\nCopy **formatted text** and [a link](https://example.com).\n\n- First item\n- Second item\n\n```ts\nconst answer = 42;\n```';

test('a Mod rewrite preserves both original reply copy formats', async ({
  page,
  context,
}, info) => {
  // 【補足】ブラウザのクリップボード読み書き権限を与える。これが無いと navigator.clipboard.readText() が拒否される。
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const scenario = createWebShellDaemonScenario({
    events: [
      userTextEvent('Show a Markdown example.', { id: 1 }),
      assistantTextEvent(content, { id: 2 }),
      turnCompleteEvent('copy-mod-row', { id: 3 }),
    ],
  });
  // 【補足】'session_mod_rows' 機能を有効にすると、クライアントは各メッセージ行を描画する前に
  // デーモンの /session/:id/mod-row へ「この行を Mod が書き換えるか」を問い合わせる
  // （daemon/session/DaemonSessionProvider.tsx の ModRowAsker）。
  // 下の page.route() でその問い合わせを横取りし、元の本文が送られてきたことを確認したうえで
  // '## Rewritten reply' に書き換えた props を返す。
  scenario.capabilities.features.push('session_mod_rows');
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(info.project.use.baseURL),
  });
  await page.route(
    `**/session/${scenario.sessionId}/mod-row`,
    async (route) => {
      expect(route.request().postDataJSON()).toEqual({
        component: 'AssistantMessage',
        props: { text: content, isFirstOfReply: true },
      });
      await route.fulfill({
        json: {
          status: 'answered',
          props: { text: '## Rewritten reply', isFirstOfReply: true },
        },
      });
    },
  );
  await page.goto(`/session/${scenario.sessionId}?lang=en`);
  await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId: scenario.sessionId,
      replayedCount: scenario.events.length,
    }),
  );

  // 【補足】画面には書き換え後の見出しだけが表示され、元の 'Markdown example' 見出しは出ない。
  // それでも 2 種類のコピーボタンは、画面表示ではなく元の返信内容（plainContent / content）をコピーすること。
  // クリップボードへの書き込みは非同期なので expect.poll() で繰り返し読み取って待つ。
  const row = page.locator('[data-web-shell-message-row]').filter({
    has: page.getByRole('heading', { name: 'Rewritten reply' }),
  });
  await expect(row).toBeVisible();
  await expect(
    page.getByRole('heading', { name: 'Markdown example' }),
  ).toHaveCount(0);
  await row.getByRole('button', { name: 'Copy content', exact: true }).click();
  await expect
    .poll(() => page.evaluate(() => navigator.clipboard.readText()))
    .toBe(plainContent);
  await row.getByRole('button', { name: 'Copy Markdown source' }).click();
  await expect
    .poll(() => page.evaluate(() => navigator.clipboard.readText()))
    .toBe(content);
});

// 【補足】言語（英/中）× テーマ（light/dark）の 4 通りで、フッターのボタン群を詳しく検証する。
// `as const` で配列要素をリテラル型（'en' | 'zh-CN'）に固定している。英語・ライトのときだけ @smoke タグを付ける。
// 検証の流れ:
// 1. 最新の返信ではフッター（コピー等のボタン）が常に表示（opacity 1）。タイムスタンプはホバー時だけ表示される。
// 2. 古い返信のフッターは普段は非表示（opacity 0）で、ホバーすると表示される。
//    ツールチップの吹き出しにマウスを移すとツールチップは消える（吹き出しがマウスを捕まえて居座らない）。
// 3. ボタンの並び順（Copy の直後に Copy Markdown）と「New chat from here」アイコンの寸法・回転・線幅。
// 4. 各ボタンは title 属性ではなく独自ツールチップを使い、黒背景・白文字・矢印付きで、Escape で閉じる。
// 5. クリックや Enter キーで、それぞれ Markdown 原文 / プレーンテキストがコピーされる。
//    毎回クリップボードを 'SENTINEL' で上書きしてから操作し、前回のコピー結果を誤って合格としないようにしている。
// 6. 次のユーザー発言が来ると、それまで最新だった返信のフッターは非表示に戻る。
for (const language of ['en', 'zh-CN'] as const) {
  for (const theme of ['light', 'dark'] as const) {
    test(`assistant footer copies complete Markdown beside Copy (${language}, ${theme})${language === 'en' && theme === 'light' ? ' @smoke' : ''}`, async ({
      page,
      context,
    }, info) => {
      const copyLabel = language === 'en' ? 'Copy content' : '复制内容';
      const markdownLabel =
        language === 'en' ? 'Copy Markdown source' : '复制 Markdown 源文';
      const newChatLabel =
        language === 'en' ? 'New chat from here' : '从此处新建对话';
      await context.grantPermissions(['clipboard-read', 'clipboard-write']);
      const scenario = createWebShellDaemonScenario({
        events: [
          userTextEvent('Earlier question.', { id: 1 }),
          assistantTextEvent('Earlier answer.', { id: 2 }),
          turnCompleteEvent('earlier', { id: 3 }),
          userTextEvent('Show a Markdown example.', { id: 4 }),
          // 【補足】branchRecordId を付けると、その返信から分岐した新規チャットを作れるようになり、
          // 「New chat from here」ボタンが表示される。
          assistantTextEvent(content, {
            id: 5,
            branchRecordId: '22222222-2222-4222-8222-222222222222',
          }),
          turnCompleteEvent('copy-markdown', { id: 6 }),
        ],
      });
      const daemon = await installMockDaemon(page, scenario, {
        baseURL: String(info.project.use.baseURL),
      });
      await page.goto(
        `/session/${scenario.sessionId}?theme=${theme}&lang=${language}`,
      );
      await daemon.sse.waitForConnection(scenario.sessionId);
      await daemon.sendEvent(
        replayCompleteEvent({
          sessionId: scenario.sessionId,
          replayedCount: scenario.events.length,
        }),
      );
      const row = page.locator('[data-web-shell-message-row]').filter({
        has: page.getByRole('heading', { name: 'Markdown example' }),
      });
      await expect(row).toBeVisible();
      await page.mouse.move(0, 0, { steps: 12 });
      const markdown = row.getByRole('button', {
        name: markdownLabel,
        exact: true,
      });
      // 【補足】locator('..') は親要素（ボタン群のコンテナ）を指す XPath 風の指定。
      // コンテナの opacity でフッター全体の表示/非表示を判定している。
      const copy = markdown
        .locator('..')
        .getByRole('button', { name: copyLabel, exact: true });
      await expect(markdown).toBeVisible();
      await expect(markdown.locator('..')).toHaveCSS('opacity', '1');
      const timestamp = markdown
        .locator('..')
        .locator(':scope > span[aria-hidden="true"]');
      await expect(timestamp).toHaveCSS('opacity', '0');
      await row.hover();
      await expect(timestamp).toHaveCSS('opacity', '1');
      await page.mouse.move(0, 0, { steps: 12 });
      await expect(timestamp).toHaveCSS('opacity', '0');
      const olderMarkdown = page
        .locator('[data-web-shell-message-row]')
        .filter({ hasText: 'Earlier answer.' })
        .getByRole('button', { name: markdownLabel, exact: true });
      await expect(olderMarkdown.locator('..')).toHaveCSS('opacity', '0');
      await olderMarkdown.hover();
      await expect(olderMarkdown.locator('..')).toHaveCSS('opacity', '1');
      const olderCopy = olderMarkdown
        .locator('..')
        .getByRole('button', { name: copyLabel, exact: true });
      await hoverAction(page, olderCopy);
      const tooltipBubble = page.locator('[data-slot="tooltip-content"]');
      await expect(tooltipBubble).toBeVisible();
      const bubbleBox = (await tooltipBubble.boundingBox())!;
      await page.mouse.move(
        bubbleBox.x + bubbleBox.width / 2,
        bubbleBox.y + bubbleBox.height / 2,
        { steps: 6 },
      );
      await expect(tooltipBubble).toHaveCount(0);
      await page.mouse.move(0, 0, { steps: 12 });
      await expect(olderMarkdown.locator('..')).toHaveCSS('opacity', '0');
      expect(
        await copy.evaluate((button) =>
          button.nextElementSibling?.getAttribute('aria-label'),
        ),
      ).toBe(markdownLabel);
      const newChat = row.getByRole('button', {
        name: newChatLabel,
        exact: true,
      });
      const icon = newChat.locator('svg');
      await expect(icon).toHaveCSS('width', '13px');
      await expect(icon).toHaveCSS('height', '13px');
      // 【補足】matrix(0, 1, -1, 0, 0, 0) は 90 度回転を表す CSS 変換行列。
      await expect(icon).toHaveCSS('transform', 'matrix(0, 1, -1, 0, 0, 0)');
      await expect(icon).toHaveCSS('stroke-width', '2.4px');
      for (const [button, label] of [
        [copy, copyLabel],
        [markdown, markdownLabel],
        [newChat, newChatLabel],
      ] as const) {
        await expect(button).not.toHaveAttribute('title');
        await hoverAction(page, button);
        await expect(page.getByRole('tooltip')).toHaveText(label);
        const content = page.locator('[data-slot="tooltip-content"]');
        await expect(content).toHaveCSS('background-color', 'rgb(0, 0, 0)');
        await expect(content).toHaveCSS('color', 'rgb(255, 255, 255)');
        await expect(
          content.locator('[data-slot="tooltip-arrow"] path').first(),
        ).toHaveCSS('fill', 'rgb(0, 0, 0)');
        await expect(content).toHaveClass(/\bring-border\b/);
        await expect(content).toHaveCSS('box-shadow', /rgb\(64, 64, 64\)/);
        await expect(
          content.locator('[data-slot="tooltip-arrow"] path'),
        ).toHaveCount(2);
        await expect(
          content.locator('[data-slot="tooltip-arrow"] path').last(),
        ).toHaveCSS('stroke', 'rgb(64, 64, 64)');
        await button.press('Escape');
        await expect(page.getByRole('tooltip')).toHaveCount(0);
      }
      await hoverAction(page, newChat);
      await expect(page.getByRole('tooltip')).toHaveText(newChatLabel);
      await page.screenshot({
        path: info.outputPath('copy-markdown.png'),
        fullPage: true,
        animations: 'disabled',
      });
      await page.mouse.move(0, 0, { steps: 12 });
      await markdown.click();
      await expect
        .poll(() => page.evaluate(() => navigator.clipboard.readText()))
        .toBe(content);
      // 【補足】コピー直後、押したボタンのアイコンは一時的にチェックマーク（rect を含まない SVG）に変わり、
      // 押していない Copy ボタンはコピーアイコン（rect を含む）のまま。しばらくすると元のアイコンに戻る。
      await expect(markdown.locator('rect')).toHaveCount(0);
      await expect(copy.locator('rect')).toHaveCount(1);
      await expect(markdown.locator('rect')).toHaveCount(1);
      await page.evaluate(() => navigator.clipboard.writeText('SENTINEL'));
      await markdown.focus();
      await markdown.press('Enter');
      await expect
        .poll(() => page.evaluate(() => navigator.clipboard.readText()))
        .toBe(content);
      await page.evaluate(() => navigator.clipboard.writeText('SENTINEL'));
      await copy.click();
      await expect
        .poll(() => page.evaluate(() => navigator.clipboard.readText()))
        .toBe(plainContent);
      await page.evaluate(() => navigator.clipboard.writeText('SENTINEL'));
      await copy.focus();
      await copy.press('Enter');
      await expect
        .poll(() => page.evaluate(() => navigator.clipboard.readText()))
        .toBe(plainContent);
      await page
        .locator('[data-web-shell-composer-editor] .cm-content')
        .focus();
      await page.mouse.move(0, 0, { steps: 12 });
      await daemon.sendEvent(userTextEvent('Next question.', { id: 7 }));
      await expect(markdown.locator('..')).toHaveCSS('opacity', '0');
    });
  }
}
