/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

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
} from './utils/mockDaemon';

// 【補足】このファイルの役割: 入力欄の「シンプル版（composerVariant=simple）」の E2E テスト。
// シンプル版は、モデル選択・承認モードなどの高度な操作を隠し、「＋（追加）」「入力欄」「送信/音声入力」だけを
// 1 行に並べたコンパクトな入力欄。
// - e2e/composer-layout-harness.tsx（ChatEditor を URL パラメータ composerVariant / tags / theme で
//   切り替えて描画するハーネスページ）を開き、utils/mockDaemon.ts のモックデーモンと通信させる。
// - 検証内容: 待機時の行の高さとボタン配置、音声入力ボタンと送信ボタンの切り替え、送信/キャンセル、
//   追加メニューのキーボード操作、短い画面でのタグ 18 個 + 長文下書き時の到達性、音声入力完了後のエディタ復元。

// 【補足】Chromium の起動オプションで偽のマイク（fake media device）と許可ダイアログの自動承認を有効にし、
// 実機のマイク無しで音声入力（getUserMedia）を試せるようにする。
test.use({
  launchOptions: {
    args: [
      '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream',
    ],
  },
});

// 【補足】ハーネスページを開いて SSE 接続・replay 完了まで待つ共通ヘルパー。
// 第 3 引数はオプションオブジェクトの分割代入（デフォルト値付き）で、Java のビルダーや名前付き引数に近い使い方。
// voice=true のときは音声入力機能（voice_transcribe）を有効にしたシナリオにする。
async function openComposerHarness(
  page: Page,
  testInfo: TestInfo,
  {
    voice = false,
    tags = true,
    variant = 'simple',
  }: { voice?: boolean; tags?: boolean; variant?: 'simple' | 'default' } = {},
) {
  const scenario = createWebShellDaemonScenario(
    voice
      ? {
          capabilities: { features: ['voice_transcribe', 'workspace_voice'] },
          voice: { enabled: true, mode: 'tap' },
        }
      : {},
  );
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.goto(
    `/e2e/composer-layout-harness.html?composerVariant=${variant}&tags=${tags}&sessionId=${scenario.sessionId}`,
  );
  const connection = await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({ sessionId: connection.sessionId, replayedCount: 0 }),
  );
  return { composer: page.locator('[data-web-shell-composer]'), daemon };
}

// 【補足】control 要素の矩形が content 要素の矩形かつビューポートの内側（±1px）に完全に収まるまで待つ。
// ボタンや最終行が「スクロールやはみ出しで押せなくなっていない」ことを確認するのに使う。
async function expectInsideComposer(control: Locator, content: Locator) {
  await expect(control).toBeVisible();
  const viewport = control.page().viewportSize()!;
  await expect
    .poll(
      async () => {
        const box = await control.boundingBox();
        const outer = await content.boundingBox();
        if (!box || !outer) return false;
        return (
          box.x >= Math.max(0, outer.x) - 1 &&
          box.y >= Math.max(0, outer.y) - 1 &&
          box.x + box.width <=
            Math.min(viewport.width, outer.x + outer.width) + 1 &&
          box.y + box.height <=
            Math.min(viewport.height, outer.y + outer.height) + 1
        );
      },
      { message: 'The entire element stays inside its container and viewport' },
    )
    .toBe(true);
}

// 【補足】ライト/ダーク両テーマで、何も入力していない待機時のシンプル入力欄を検証する:
// - 表示されるボタンは「＋」と送信（無効状態）の 2 つだけ。
// - 幅 1200px と 360px の両方で行の高さが 72px 以下、左から「＋」→ 入力欄 → 送信の順に並び、横にはみ出さない。
// - モデル/モード/音声入力ボタンは表示されない。
for (const theme of ['light', 'dark']) {
  test(`simple composer keeps its resting row compact in ${theme} theme`, async ({
    page,
  }, testInfo) => {
    const scenario = createWebShellDaemonScenario();
    const daemon = await installMockDaemon(page, scenario, {
      baseURL: String(testInfo.project.use.baseURL),
    });
    await page.goto(
      `/e2e/composer-layout-harness.html?composerVariant=simple&tags=false&theme=${theme}&sessionId=${scenario.sessionId}`,
    );
    const connection = await daemon.sse.waitForConnection(scenario.sessionId);
    await daemon.sendEvent(
      replayCompleteEvent({
        sessionId: connection.sessionId,
        replayedCount: 0,
      }),
    );
    const composer = page.locator('[data-web-shell-composer-variant="simple"]');
    const content = composer.locator('[data-web-shell-composer-content]');
    const editor = composer.locator('[data-web-shell-composer-editor]');
    const add = composer.getByTestId('composer-add-menu-trigger');
    const send = composer.locator('[data-web-shell-composer-submit]');
    await expect(editor).toBeVisible();
    await expect(send).toBeVisible();
    await expect(send).toBeDisabled();
    await expect(composer.locator('button:visible')).toHaveCount(2);
    await expect(page.getByText('Loading...', { exact: true })).toHaveCount(0);

    for (const width of [1200, 360]) {
      await page.setViewportSize({ width, height: 844 });
      const row = (await content.boundingBox())!;
      const addBox = (await add.boundingBox())!;
      const editorBox = (await editor.boundingBox())!;
      const primaryBox = (await send.boundingBox())!;
      expect(row.height).toBeLessThanOrEqual(72);
      expect(addBox.x + addBox.width).toBeLessThanOrEqual(editorBox.x + 1);
      expect(editorBox.x + editorBox.width).toBeLessThanOrEqual(
        primaryBox.x + 1,
      );
      expect(addBox.y).toBeLessThan(row.y + row.height);
      expect(primaryBox.y).toBeLessThan(row.y + row.height);
      expect(
        await content.evaluate(
          (element) => element.scrollWidth <= element.clientWidth,
        ),
      ).toBe(true);
      await expect(
        composer.locator('[data-web-shell-model-button]'),
      ).toHaveCount(0);
      await expect(
        composer.locator('[data-web-shell-mode-button]'),
      ).toHaveCount(0);
      await expect(
        page.getByRole('button', { name: 'Start voice dictation' }),
      ).toHaveCount(0);
    }
    await page.screenshot({ path: testInfo.outputPath(`simple-${theme}.png`) });
  });
}

// 【補足】音声入力が使える場合、入力欄が空なら「音声入力開始」ボタン、文字を入力すると「送信」ボタンに
// 入れ替わる（同じ位置を共有し、表示ボタン数は常に 2）ことを確認する。
// addInitScript で navigator.mediaDevices を差し替え、getUserMedia が永遠に解決しない Promise を返すようにして
// 実際のマイクアクセスを発生させない。プロンプト要求が送られていないことも確認する。
test('simple composer switches between available dictation and send', async ({
  page,
}, testInfo) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: () => new Promise(() => undefined),
      },
    });
  });
  const scenario = createWebShellDaemonScenario({
    capabilities: {
      features: ['voice_transcribe', 'workspace_voice'],
    },
    voice: { enabled: true },
  });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.goto(
    `/e2e/composer-layout-harness.html?composerVariant=simple&tags=false&sessionId=${scenario.sessionId}`,
  );
  const connection = await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({ sessionId: connection.sessionId, replayedCount: 0 }),
  );
  const composer = page.locator('[data-web-shell-composer-variant="simple"]');
  const editor = composer.locator('.cm-content[contenteditable="true"]');
  const microphone = composer.getByRole('button', {
    name: 'Start voice dictation',
    exact: true,
  });
  const send = composer.locator('[data-web-shell-composer-submit]');
  await expect(microphone).toBeVisible();
  await expect(microphone).toBeEnabled();
  await expect(send).toBeHidden();
  await expect(composer.locator('button:visible')).toHaveCount(2);

  await editor.fill('Ready to send');
  await expect(microphone).toBeHidden();
  await expect(send).toBeVisible();
  await expect(send).toBeEnabled();
  await expect(composer.locator('button:visible')).toHaveCount(2);

  await editor.fill('');
  await expect(microphone).toBeVisible();
  await expect(send).toBeHidden();
  expect(daemon.promptRequests()).toHaveLength(0);
});

// 【補足】複数行入力で入力欄が縦に伸び、送信するとモックデーモンにプロンプト要求が 1 件届き（本文に '第二行' を含む）、
// 送信後はプレースホルダー表示に戻ること。送信直後（実行中）のボタンはキャンセル（停止）として働き、
// 押すと /cancel への要求が 1 件送られることを確認する。
test('simple composer grows, submits, and cancels through the existing session', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.goto(
    `/e2e/composer-layout-harness.html?composerVariant=simple&tags=false&sessionId=${scenario.sessionId}`,
  );
  const connection = await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({ sessionId: connection.sessionId, replayedCount: 0 }),
  );
  const composer = page.locator('[data-web-shell-composer-variant="simple"]');
  const content = composer.locator('[data-web-shell-composer-content]');
  const editor = composer.locator('.cm-content[contenteditable="true"]');
  await expect(editor).toBeEditable();
  const restingHeight = (await content.boundingBox())!.height;
  const prompt = 'First line\n第二行\nThird line\nFourth line';
  await editor.fill(prompt);
  await expect
    .poll(async () => (await content.boundingBox())!.height)
    .toBeGreaterThan(restingHeight);
  const send = composer.locator('[data-web-shell-composer-submit]');
  await expect(send).toBeEnabled();
  await send.click();
  await expect.poll(() => daemon.promptRequests().length).toBe(1);
  expect(JSON.stringify(daemon.promptRequests()[0].body)).toContain('第二行');
  await expect(editor.locator('.cm-placeholder')).toBeVisible();
  await expect(send).toBeEnabled();
  await send.click();
  await expect
    .poll(
      () =>
        daemon.requests.filter((request) => request.path.endsWith('/cancel'))
          .length,
    )
    .toBe(1);
});

// 【補足】シンプル版でも「＋」メニューがキーボードだけで操作できること（アクセシビリティ）:
// Enter で開くと先頭の「ファイル」項目にフォーカス、→ でサブメニュー（添付）を開き、Escape 2 回で閉じて
// フォーカスが「＋」ボタンに戻る。モデル/モード/プランなどの高度な項目は出ないことも確認する。
test('simple add menu remains keyboard accessible without advanced controls', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.goto(
    `/e2e/composer-layout-harness.html?composerVariant=simple&tags=false&sessionId=${scenario.sessionId}`,
  );
  const connection = await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({ sessionId: connection.sessionId, replayedCount: 0 }),
  );
  const add = page.getByTestId('composer-add-menu-trigger');
  await expect(add).toBeEnabled();
  await add.focus();
  await page.keyboard.press('Enter');
  const fileMenu = page.getByTestId('composer-add-menu-file');
  await expect(fileMenu).toBeFocused();
  await expect(page.locator('[data-web-shell-model-button]')).toHaveCount(0);
  await expect(page.locator('[data-web-shell-mode-button]')).toHaveCount(0);
  await expect(page.getByTestId('composer-add-menu-plan')).toHaveCount(0);
  await page.keyboard.press('ArrowRight');
  await expect(page.getByTestId('composer-add-menu-file-attach')).toBeVisible();
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await expect(fileMenu).toBeHidden();
  await expect(add).toBeFocused();
});

// 【補足】高さ 500px の短い画面で、タグ 18 個と 30 行の下書きがあっても送信ボタンと「＋」が押せる位置にあり、
// 下書きの最終行までスクロールで到達できることを、デスクトップ（CodeMirror）とタッチ（textarea）の両方で検証する。
// test.describe 内の test.use() で、その describe 配下のテストだけビューポートやタッチ設定を変えている。
// タッチ版では展開（expand）→ 通常版 → 折りたたみ（collapse）→ シンプル版と切り替えても、
// textarea の DOM 要素自体が作り直されず（elementHandle が同一）、下書きとタグが保持されることも確認する。
for (const touch of [false, true]) {
  test.describe(`${touch ? 'touch' : 'desktop'} short viewport`, () => {
    test.use({
      viewport: { width: touch ? 390 : 600, height: 500 },
      hasTouch: touch,
      isMobile: touch,
    });

    test('keeps actions and the final draft line reachable with 18 tags @smoke', async ({
      page,
    }, testInfo) => {
      const { composer, daemon } = await openComposerHarness(page, testInfo);
      const editor = composer.locator(
        touch
          ? 'textarea[data-web-shell-composer-editor]'
          : '.cm-content[contenteditable="true"]',
      );
      const content = composer.locator('[data-web-shell-composer-content]');
      const send = composer.locator('[data-web-shell-composer-submit]');
      const add = composer.getByTestId('composer-add-menu-trigger');
      const tags = composer.locator('[data-web-shell-composer-tag]');
      const draft = Array.from(
        { length: 30 },
        (_, index) => `Draft line ${index + 1}`,
      ).join('\n');
      await expect(editor).toBeEditable();
      await expect(tags).toHaveCount(18);
      const original = await editor.elementHandle();
      await editor.fill(draft);
      await expect(send).toBeEnabled();
      await expectInsideComposer(send, content);
      await expectInsideComposer(add, content);

      if (touch) {
        await composer.locator('[data-web-shell-composer-expand]').click();
        await expect(composer).toHaveAttribute(
          'data-web-shell-composer-variant',
          'default',
        );
        await expect(editor).toHaveValue(draft);
        await expectInsideComposer(send, content);
        await composer.locator('[data-web-shell-composer-collapse]').click();
        await expect(composer).toHaveAttribute(
          'data-web-shell-composer-variant',
          'simple',
        );
        expect(
          await editor.evaluate((node, before) => node === before, original),
        ).toBe(true);
        await expect(editor).toHaveValue(draft);
        await expect(tags).toHaveCount(18);
        await expectInsideComposer(send, content);
        await expectInsideComposer(add, content);
        await editor.evaluate((node: HTMLTextAreaElement) => {
          node.scrollTop = node.scrollHeight;
        });
        expect(
          await editor.evaluate(
            (node: HTMLTextAreaElement) =>
              node.scrollHeight > node.clientHeight &&
              node.scrollTop > 0 &&
              node.scrollTop + node.clientHeight >= node.scrollHeight - 1,
          ),
        ).toBe(true);
      } else {
        const scroller = composer.locator('.cm-scroller');
        await scroller.evaluate((node) => {
          node.scrollTop = node.scrollHeight;
        });
        await expectInsideComposer(
          editor.locator('.cm-line').filter({ hasText: /^Draft line 30$/ }),
          scroller,
        );
        expect(
          await scroller.evaluate((node) => node.scrollTop),
        ).toBeGreaterThan(0);
      }
      expect(daemon.promptRequests()).toHaveLength(0);
    });
  });
}

// 【補足】音声入力（dictation）を終えたとき、同じエディタ要素・フォーカス・複数行の高さが復元されることのテスト。
// パラメータ: デスクトップ/タッチ × シンプル/通常版 × field-sizing CSS 対応/非対応（fallback）。
// - field-sizing: content は textarea を内容に合わせて自動伸縮させる新しい CSS。非対応ブラウザ向けの
//   JS による高さ調整（fallback）が働くことを、CSS.supports を偽装して確かめる。
// - 音声のストリーミング通信（WebSocket /voice/stream）は page.routeWebSocket で横取りし、
//   'stop' コマンドを受けたら確定文字列（final）を返すモックサーバーとして振る舞う。
// - 流れ: 開始ボタン → （シンプル版では入力欄が隠れる）→ 停止ボタン → 入力欄が再表示され、
//   同一 DOM 要素のまま文字起こし結果が入り、フォーカスと高さ（100px 超、上限 200/300px 程度）が戻る。
// - 送信はされず（promptRequests が 0）、WebSocket へのコマンドは start → stop の順であること。
test.describe('dictation completion', () => {
  for (const { touch, fallback, variant } of [
    { touch: false, fallback: false, variant: 'simple' },
    { touch: true, fallback: false, variant: 'simple' },
    { touch: true, fallback: true, variant: 'simple' },
    { touch: true, fallback: true, variant: 'default' },
  ] as const) {
    test.describe(`${touch ? 'touch' : 'desktop'} ${variant} ${fallback ? 'fallback' : 'native'}`, () => {
      test.use({
        viewport: { width: touch ? 390 : 600, height: 844 },
        hasTouch: touch,
        isMobile: touch,
      });

      test('restores the same editor, focus, and multiline transcript height @smoke', async ({
        page,
        browserName,
      }, testInfo) => {
        // 【補足】偽マイク（fake media）は Chromium の起動オプションでしか使えないので、他ブラウザではスキップする。
        test.skip(browserName !== 'chromium', 'Uses Chromium fake media');
        if (fallback) {
          await page.addInitScript(() => {
            const supports = CSS.supports.bind(CSS);
            CSS.supports = (property: string, value?: string) =>
              property === 'field-sizing'
                ? false
                : value === undefined
                  ? supports(property)
                  : supports(property, value);
          });
        }
        const transcript = Array.from(
          { length: 8 },
          (_, index) => `Transcript line ${index + 1}`,
        ).join('\n');
        const commands: string[] = [];
        await page.routeWebSocket(/\/voice\/stream(?:\?|$)/, (socket) => {
          socket.onMessage((message) => {
            if (typeof message !== 'string') return;
            const { type } = JSON.parse(message) as { type: string };
            commands.push(type);
            if (type === 'stop') {
              socket.send(JSON.stringify({ type: 'final', text: transcript }));
            }
          });
        });
        const { composer, daemon } = await openComposerHarness(page, testInfo, {
          voice: true,
          tags: false,
          variant,
        });
        const editor = composer.locator(
          touch
            ? 'textarea[data-web-shell-composer-editor]'
            : '.cm-content[contenteditable="true"]',
        );
        await expect(editor).toBeVisible();
        if (fallback) {
          await page.addStyleTag({
            content:
              'textarea[data-web-shell-composer-editor] { field-sizing: fixed !important; }',
          });
          await expect(editor).toHaveCSS('field-sizing', 'fixed');
          expect(
            await page.evaluate(() => CSS.supports('field-sizing', 'content')),
          ).toBe(false);
        }
        const original = await editor.elementHandle();
        await composer
          .getByRole('button', { name: 'Start voice dictation', exact: true })
          .click();
        const stop = composer.getByRole('button', {
          name: 'Stop dictation',
          exact: true,
        });
        await expect(stop).toBeVisible();
        if (variant === 'simple') await expect(editor).toBeHidden();
        await stop.click();
        await expect(editor).toBeVisible();
        expect(
          await editor.evaluate((node, before) => node === before, original),
        ).toBe(true);
        if (touch) {
          await expect(editor).toHaveValue(`${transcript} `);
          // 【補足】expect.soft は失敗してもテストを即中断せず、最後にまとめて失敗として報告する。
          await expect
            .soft(
              editor,
              'Dictation returns focus after the editor is revealed',
            )
            .toBeFocused();
          await expect
            .poll(async () => (await editor.boundingBox())!.height)
            .toBeGreaterThan(100);
          expect((await editor.boundingBox())!.height).toBeLessThanOrEqual(
            variant === 'simple' ? 201 : 301,
          );
        } else {
          await expect(editor.locator('.cm-line')).toHaveText(
            transcript.split('\n'),
          );
          await expect(editor).toBeFocused();
        }
        await expect(
          composer.locator('[data-web-shell-composer-submit]'),
        ).toBeEnabled();
        expect(commands).toEqual(['start', 'stop']);
        expect(daemon.promptRequests()).toHaveLength(0);
      });
    });
  }
});
