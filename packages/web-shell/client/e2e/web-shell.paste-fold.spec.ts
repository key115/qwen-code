/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: コンポーザー（入力欄、CodeMirror エディタ）への貼り付け（paste）処理を
// 実ブラウザで確かめる Playwright E2E テスト。長文の貼り付けを添付カードに折りたたむ「paste fold」と、
// クリップボードに画像と URL/テキストが同時に入っている場合の振り分けを検証する。
//
// Oversized pastes fold into an attachment card. The card is exercised here in
// a real browser; the send path it feeds is covered at the actions layer, where
// the mock daemon has no attachment store.
//
// 日本語
// 大きすぎる貼り付けは添付カード（attachment card）に折りたたまれる。ここではそのカードを実ブラウザで動かして確認する。
// カードが送信処理に渡すデータの経路は actions 層のテストでカバーしている（モックデーモンには添付ファイルの保存先が無いため）。

import {
  expect,
  test,
  type Locator,
  type Page,
  type TestInfo,
} from '@playwright/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  type MockDaemonController,
  type WebShellDaemonScenario,
} from './utils/mockDaemon';

// 【補足】入力欄（CodeMirror の編集領域）と添付カード表示領域のセレクタ。
const COMPOSER_EDITOR = '[data-web-shell-composer-editor] .cm-content';
const COMPOSER_ATTACHMENTS = '[data-web-shell-composer-attachments]';

// 【補足】installMockDaemon に Playwright 設定の baseURL を渡す薄いラッパー。
async function installScenario(
  page: Page,
  scenario: WebShellDaemonScenario,
  testInfo: TestInfo,
): Promise<MockDaemonController> {
  return installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
}

// 【補足】セッション画面を開き、SSE 接続 → replay_complete 送信 → Loading 表示が消えるまで待つ共通準備処理。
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
    replayCompleteEvent({
      sessionId: connection.sessionId,
      replayedCount: scenario.events.length,
    }),
  );
  await expect(page.getByText('Loading...')).toHaveCount(0);
}

// 【補足】実際の OS クリップボードは使わず、ブラウザ内で DataTransfer にテキストを入れた ClipboardEvent('paste') を
// エディタ要素へ発火させて貼り付けを再現する。evaluate の第 2 引数（text）がブラウザ側コールバックの pasted に渡される。
async function pasteText(editor: Locator, text: string): Promise<void> {
  await editor.evaluate((element, pasted) => {
    const clipboard = new DataTransfer();
    clipboard.setData('text/plain', pasted);
    element.dispatchEvent(
      new ClipboardEvent('paste', {
        bubbles: true,
        cancelable: true,
        clipboardData: clipboard,
      }),
    );
  }, text);
}

// 【補足】「line 0」〜「line N-1」の N 行テキストを作る。折りたたみのしきい値を超える長文の生成に使う。
function longText(lines: number): string {
  return `${Array.from({ length: lines }, (_, i) => `line ${i}`).join('\n')}\n`;
}

// 【補足】クリップボードに PNG 画像とテキストが同時に入っている貼り付けの振り分けを 3 ケースで検証する。
// - 空の入力欄に画像 URL: ブラウザで画像をコピーした場合とみなし、画像を添付してテキストは入れない
// - 空の入力欄に PPT のテキスト: PowerPoint 等は画像（プレビュー）とテキストを同時にコピーするので、テキストを優先
// - /fork のようなコマンド入力中: コマンド引数として URL テキストをそのまま入れ、画像は添付しない
// atob の base64 文字列は 1×1 ピクセルの PNG。
test('distinguishes copied image URLs from PPT text and command arguments @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoSession(page, scenario, daemon);
  const editor = page.locator(COMPOSER_EDITOR);

  for (const { draft, text } of [
    { draft: '', text: 'https://example.com/image.png' },
    { draft: '', text: 'PPT editable text\nSecond line' },
    { draft: '/fork ', text: 'https://example.com/image.png' },
  ]) {
    await editor.fill(draft);
    await editor.evaluate((element, pasted) => {
      const clipboard = new DataTransfer();
      const bytes = Uint8Array.from(
        atob(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aD1sAAAAASUVORK5CYII=',
        ),
        (c) => c.charCodeAt(0),
      );
      clipboard.items.add(
        new File([bytes], 'image.png', { type: 'image/png' }),
      );
      clipboard.setData('text/plain', pasted);
      element.dispatchEvent(
        new ClipboardEvent('paste', {
          bubbles: true,
          cancelable: true,
          clipboardData: clipboard,
        }),
      );
    }, text);
    const images = page.locator('[data-web-shell-composer-images] img');
    if (!draft && text.startsWith('https:')) {
      await expect(images).toHaveCount(1);
      await expect(editor).not.toContainText(text);
      await page.screenshot({
        path: testInfo.outputPath('image-url-paste.png'),
      });
      await page
        .getByRole('button', { name: 'Remove image', exact: true })
        .click();
    } else if (draft) {
      await expect(editor).toContainText(draft + text);
      await expect(images).toHaveCount(0);
    } else {
      await expect(editor).toContainText('PPT editable text');
      await expect(editor).toContainText('Second line');
      await expect(images).toHaveCount(0);
    }
  }
});

// 【補足】クリップボードの types に 'Files' があると宣言されているのに、実際のファイルが取れない貼り付けで、
// 「1 file(s) were unavailable and skipped.」と警告を出し、画像も添付しないことを検証する。
// Object.defineProperty で DataTransfer.types を偽装してその状況を作っている。
test('warns for an advertised file paste with no available files @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoSession(page, scenario, daemon);
  await page.locator(COMPOSER_EDITOR).evaluate((element) => {
    const clipboard = new DataTransfer();
    Object.defineProperty(clipboard, 'types', { value: ['Files'] });
    element.dispatchEvent(
      new ClipboardEvent('paste', {
        bubbles: true,
        cancelable: true,
        clipboardData: clipboard,
      }),
    );
  });
  await expect(
    page.getByText('1 file(s) were unavailable and skipped.', { exact: true }),
  ).toBeVisible();
  await expect(page.locator('[data-web-shell-composer-images]')).toHaveCount(0);
  await page.screenshot({
    path: testInfo.outputPath('unavailable-file-paste.png'),
  });
});

// 【補足】250 行の貼り付けが添付カードに折りたたまれ、エディタ本体には本文が入らないことを検証する。
test('folds a long paste into a card and keeps the editor empty @paste-fold @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoSession(page, scenario, daemon);

  const editor = page.locator(COMPOSER_EDITOR);
  const text = longText(250);
  await pasteText(editor, text);

  const attachments = page.locator(COMPOSER_ATTACHMENTS);
  await expect(attachments).toBeVisible();
  // The card is titled by the content's first line; the attachment's name is
  // that same title with a .txt suffix, which the card does not show, and only
  // a size sits beside the action.
  // 日本語訳: カードのタイトルは内容の 1 行目。添付ファイル名はそのタイトルに .txt を付けたものだが、カードには表示しない。
  // 操作ボタンの横にはサイズだけを表示する（行数は出さない）。
  await expect(attachments).toContainText('line 0');
  await expect(attachments).not.toContainText('.txt');
  await expect(attachments).not.toContainText('lines');
  await expect(attachments).toContainText(/\d+(\.\d+)? (B|KB|MB)/);
  await expect(page.getByRole('button', { name: 'Show inline' })).toBeVisible();
  // The placeholder lives inside `.cm-content`, so assert on the pasted text.
  // 日本語訳: プレースホルダーも `.cm-content` の中にあるので（「空であること」ではなく）貼り付けた本文が無いことで判定する。
  await expect(editor).not.toContainText('line 249');
});

// 【補足】短い貼り付けは折りたたまず、そのままエディタに入ることを検証する（しきい値の反対側の確認）。
test('keeps a short paste inline @paste-fold @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoSession(page, scenario, daemon);

  const editor = page.locator(COMPOSER_EDITOR);
  await pasteText(editor, 'short line\nsecond line\n');

  await expect(editor).toContainText('short line');
  await expect(page.locator(COMPOSER_ATTACHMENTS)).toHaveCount(0);
});

// 【補足】折りたたまれたカードの「Show inline」を押すと、カードが消えて全文がエディタへ展開されることを検証する。
test('moves the folded paste into the editor on request @paste-fold @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoSession(page, scenario, daemon);

  const editor = page.locator(COMPOSER_EDITOR);
  const text = longText(250);
  await pasteText(editor, text);
  await expect(page.locator(COMPOSER_ATTACHMENTS)).toBeVisible();

  await page.getByRole('button', { name: 'Show inline' }).click();

  await expect(page.locator(COMPOSER_ATTACHMENTS)).toHaveCount(0);
  await expect(editor).toContainText('line 249');
});
