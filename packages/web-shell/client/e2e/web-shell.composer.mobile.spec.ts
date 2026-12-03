/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Mobile composer backend (#5958). Runs under the `mobile-chromium` (Pixel 7)
// and `mobile-webkit` (iPhone 13) projects — both emulate touch, coarse
// pointer, and no hover — where the composer must render the plain-textarea
// backend instead of CodeMirror.
//
// 日本語
// モバイル用の入力欄（composer）バックエンドのテスト（#5958）。`mobile-chromium`（Pixel 7）と
// `mobile-webkit`（iPhone 13）の Playwright プロジェクトで実行される。どちらもタッチ操作・粗いポインター
// （coarse pointer: 指での操作）・ホバー無しをエミュレートしており、この環境では入力欄は CodeMirror ではなく
// 素の textarea バックエンドで描画されなければならない。
// 【補足】このファイルの役割: モバイル端末での入力欄まわりを網羅的に検証する E2E テスト群。
// - シンプル版入力欄（simple variant）と詳細版（advanced/default）の切替、下書き・添付の保持。
// - 追加メニュー（ボトムシート形式のドロワー）やモデル選択シートの項目とタッチ領域（44px 以上）。
// - ソフトウェアキーボード表示時に入力欄や送信ボタンがキーボードに隠れないこと（visualViewport の扱い）。
// - 空セッション（welcome 画面）でのレイアウト、サイドバー、スクロールなど。
// テスト用ページは e2e/composer-layout-harness.html などのハーネス（テスト専用の HTML）や通常のセッション画面を使う。
// モックデーモンは utils/mockDaemon.ts、空画面のレイアウト検証は utils/emptyMobileComposer.ts を利用する。

import {
  expect,
  test,
  type Locator,
  type Page,
  type TestInfo,
} from '@playwright/test';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  turnCompleteEvent,
  type DaemonRequestRecord,
  type MockDaemonController,
  type WebShellDaemonScenario,
} from './utils/mockDaemon';
import {
  emptyMobileComposerLayout,
  expectEmptyMobileComposerAnchored,
  expectEmptyMobileWelcomeChromeVisible,
  gotoEmptyMobileWelcomeHarness,
} from './utils/emptyMobileComposer';
import { createGitWorkspaceScenario } from './utils/gitScenario';

// 【補足】COMPOSER_TEXTAREA: モバイルで使われる textarea 版入力欄のセレクター。
// SIDEBAR_WIDTH_STORAGE_KEY: サイドバー幅を保存する localStorage のキー（保存値がモバイル表示に影響しないかの検証用）。
// TEST_KEYBOARD_TOP: 疑似ソフトウェアキーボードの上端の y 座標（px）。これより下はキーボードに隠れている扱い。
const COMPOSER_TEXTAREA = 'textarea[data-web-shell-composer-editor]';
const SIDEBAR_WIDTH_STORAGE_KEY = 'qwen-code-web-shell-sidebar-width';
const TEST_KEYBOARD_TOP = 437.5;

// 【補足】ブラウザのエミュレーションでは本物のソフトウェアキーボードが出ないため、テスト用の疑似キーボードを仕込む。
// page.addInitScript() はページ内のスクリプトより先に実行されるので、アプリの起動前に次の準備ができる:
// 1. window.visualViewport（実際に見えている領域を表す API）を差し替え、キーボード表示中は高さを keyboardTop に縮める。
// 2. __setTestSoftwareKeyboard(true/false) で、画面下部に不透明な帯（キーボード役）を出し入れし、resize イベントを発火する。
// 3. 入力欄 textarea からフォーカスが外れたら（focusout）キーボードを閉じる（実機と同じ挙動）。
// アプリは visualViewport の変化を見て入力欄をキーボードの上へ持ち上げる必要があり、それを検証するための仕組み。
async function installTestSoftwareKeyboard(page: Page): Promise<void> {
  await page.addInitScript((keyboardTop) => {
    let open = false;
    const listeners = new Map<string, Set<EventListener>>();
    const emit = (type: string) => {
      for (const listener of listeners.get(type) ?? []) {
        listener(new Event(type));
      }
    };
    Object.defineProperty(window, 'visualViewport', {
      configurable: true,
      value: {
        get height() {
          return open ? keyboardTop : window.innerHeight;
        },
        get width() {
          return window.innerWidth;
        },
        get offsetTop() {
          return 0;
        },
        get offsetLeft() {
          return 0;
        },
        get pageTop() {
          return 0;
        },
        get pageLeft() {
          return 0;
        },
        get scale() {
          return 1;
        },
        addEventListener(type: string, listener: EventListener) {
          const entries = listeners.get(type) ?? new Set<EventListener>();
          entries.add(listener);
          listeners.set(type, entries);
        },
        removeEventListener(type: string, listener: EventListener) {
          listeners.get(type)?.delete(listener);
        },
      },
    });

    const setKeyboard = (nextOpen: boolean) => {
      if (open === nextOpen) return;
      open = nextOpen;
      document.querySelector('[data-test-software-keyboard]')?.remove();
      if (open) {
        // Opaque band standing in for the software keyboard. Its `top` is the
        // visible-viewport bottom edge and it intercepts every pointer that
        // still lands under it (#17859), so a composer that has not been
        // lifted onto the inset is genuinely unreachable in these tests.
        //
        // 日本語
        // ソフトウェアキーボードの代わりとなる不透明な帯。その `top` は見えている領域（visual viewport）の下端で、
        // その下に来たポインター操作はすべてこの帯が受け止める（#17859）。そのため、キーボードの上へ
        // 持ち上げられていない入力欄は、これらのテストでは本当に操作できなくなる。
        const keyboard = document.createElement('div');
        keyboard.dataset.testSoftwareKeyboard = '';
        Object.assign(keyboard.style, {
          position: 'fixed',
          top: `${keyboardTop}px`,
          right: '0',
          bottom: '0',
          left: '0',
          zIndex: '10000',
          background: '#25272a',
          pointerEvents: 'auto',
        });
        document.body.append(keyboard);
      }
      emit('resize');
    };
    (
      window as typeof window & {
        __setTestSoftwareKeyboard: (visible: boolean) => void;
        __setTestSoftwareKeyboardSilently: (visible: boolean) => void;
      }
    ).__setTestSoftwareKeyboard = setKeyboard;
    // Same state change without the `visualViewport` resize. A shell that only
    // hears window resize must still recompute, and this is the only way to
    // tell that listener apart from the viewport one.
    //
    // 日本語
    // `visualViewport` の resize イベントを出さずに同じ状態変化だけを起こす。window の resize しか
    // 受け取らないシェルでも再計算できなければならず、window 側のリスナーと visualViewport 側のリスナーを
    // 区別して検証するにはこの方法しかない。
    (
      window as typeof window & {
        __setTestSoftwareKeyboardSilently: (visible: boolean) => void;
      }
    ).__setTestSoftwareKeyboardSilently = (nextOpen: boolean) => {
      if (open === nextOpen) return;
      open = nextOpen;
      document.querySelector('[data-test-software-keyboard]')?.remove();
    };
    document.addEventListener(
      'focusout',
      (event) => {
        if (
          event.target instanceof HTMLTextAreaElement &&
          event.target.matches('[data-web-shell-composer-editor]')
        ) {
          setKeyboard(false);
        }
      },
      true,
    );
  }, TEST_KEYBOARD_TOP);
}

// 【補足】テストコード（Node.js 側）から、ページ内に仕込んだ疑似キーボードを開閉するヘルパー。
// `window as typeof window & {...}` は、window 型に独自プロパティを足した交差型（intersection type）へのキャスト。
async function setTestSoftwareKeyboard(
  page: Page,
  visible: boolean,
): Promise<void> {
  await page.evaluate((nextVisible) => {
    (
      window as typeof window & {
        __setTestSoftwareKeyboard: (visible: boolean) => void;
      }
    ).__setTestSoftwareKeyboard(nextVisible);
  }, visible);
}

// 【補足】疑似キーボードが開いた状態で、送信ボタンが隠れずにタップできることを検証してからタップする。
// 1. タップ前のスクリーンショットをテストレポートに添付する（失敗時の調査用）。
// 2. 送信ボタンの下端がキーボード上端（TEST_KEYBOARD_TOP）より上にある。
// 3. ボタン中心の座標で elementFromPoint() を呼び、最前面の要素が送信ボタン自身（またはその子）である。
// 4. その座標をタッチでタップする。
async function expectUncoveredStableSend(
  page: Page,
  testInfo: TestInfo,
  label: string,
) {
  const send = page.locator('[data-web-shell-composer-submit]');
  const box = await send.boundingBox();
  expect(box).not.toBeNull();
  const screenshotPath = testInfo.outputPath(`${label}-before-tap.png`);
  await page.screenshot({ path: screenshotPath });
  await testInfo.attach(`${label}-before-tap`, {
    path: screenshotPath,
    contentType: 'image/png',
  });
  expect(box!.y + box!.height).toBeLessThanOrEqual(TEST_KEYBOARD_TOP);
  const center = { x: box!.x + box!.width / 2, y: box!.y + box!.height / 2 };
  expect(
    await page.evaluate(({ x, y }) => {
      const hit = document.elementFromPoint(x, y);
      const target = document.querySelector('[data-web-shell-composer-submit]');
      return hit instanceof Node && target?.contains(hit);
    }, center),
  ).toBe(true);
  await page.touchscreen.tap(center.x, center.y);
}

// 【補足】空セッションの welcome 画面で、ペイン・ヘッダー・フッター・入力欄・送信ボタンの位置（上端/下端）を
// まとめて測定して返す。キーボード開閉や回転の前後で配置を比較するために使う。
async function measureWelcomeLayout(page: Page) {
  return page.getByTestId('chat-pane-container').evaluate((pane) => {
    const measure = (selector: string) => {
      const element = pane.querySelector(selector);
      return element ? element.getBoundingClientRect() : null;
    };
    const paneRect = pane.getBoundingClientRect();
    const header = measure('[data-e2e-mobile-welcome-header]');
    const welcomeFooter = measure('[data-e2e-mobile-welcome-footer]');
    const composer = measure('[data-web-shell-composer-surface]');
    const send = measure('[data-web-shell-composer-submit]');
    if (!header || !welcomeFooter || !composer || !send) {
      throw new Error('Expected the mobile welcome chrome to render.');
    }
    return {
      paneTop: paneRect.top,
      paneBottom: paneRect.bottom,
      headerTop: header.top,
      headerBottom: header.bottom,
      welcomeFooterTop: welcomeFooter.top,
      composerTop: composer.top,
      composerBottom: composer.bottom,
      sendBottom: send.bottom,
    };
  });
}

// 【補足】シンプル版入力欄の基本動作:
// - CodeMirror（.cm-editor）ではなく textarea が使われ、空のときは送信ボタンが無効、音声入力ボタンは出ない。
// - 待機時の高さは 72px 以下。中国語で 2 行入力すると高さが伸びる。
// - モバイルでは Enter は送信ではなく改行（送信要求が 0 件のまま）。送信ボタンのタップで 2 行分のテキストが送られ、
//   入力欄が空に戻る。
test('simple mobile composer grows and submits Chinese multiline input @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await page.goto(
    `/e2e/composer-layout-harness.html?composerVariant=simple&tags=false&sessionId=${scenario.sessionId}`,
  );
  await completeReplay(page, daemon, scenario.sessionId);
  const composer = page.locator('[data-web-shell-composer-variant="simple"]');
  const textarea = composer.locator(COMPOSER_TEXTAREA);
  const content = composer.locator('[data-web-shell-composer-content]');
  const send = composer.locator('[data-web-shell-composer-submit]');
  await expect(textarea).toBeVisible();
  await expect(composer.locator('.cm-editor')).toHaveCount(0);
  await expect(send).toBeVisible();
  await expect(send).toBeDisabled();
  await expect(
    composer.getByRole('button', {
      name: 'Start voice dictation',
      exact: true,
    }),
  ).toHaveCount(0);
  const restingHeight = (await content.boundingBox())!.height;
  expect(restingHeight).toBeLessThanOrEqual(72);
  await textarea.fill('第一行');
  await textarea.press('Enter');
  await page.keyboard.insertText('第二行');
  await expect(textarea).toHaveValue('第一行\n第二行');
  expect(daemon.promptRequests()).toHaveLength(0);
  await expect
    .poll(async () => (await content.boundingBox())!.height)
    .toBeGreaterThan(restingHeight);
  await send.tap();
  await expect.poll(() => daemon.promptRequests().length).toBe(1);
  expectPromptBodyToContainText(
    firstRequestBody(daemon.promptRequests()),
    '第一行\n第二行',
  );
  await expect(textarea).toHaveValue('');
});

// 【補足】シンプル版の「+」（追加）ドロワーには、モデル選択やモード切替などの詳細コントロールを出さないことを検証する。
// 1. ドロワーの項目が期待どおりの 8 項目（写真・撮影・ファイル添付・アップロード・参照・拡張・MCP・スキル）であること。
// 2. 展開ボタンで詳細版（default variant）に切り替えると、モデル/モードボタンが入力欄に現れる。
// 3. モデル選択シートを開くとフォーカスはシート内に入るが、検索欄には入らない（勝手にキーボードが出ないように）。
//    長いモデル名は折り返して横にはみ出さない。モデルを選ぶとデーモンに変更要求が 1 件送られ、Done で閉じると
//    モデルボタンにフォーカスが戻る。
// 4. 詳細版のドロワーの各行は最小高さ 52px でアイコン付き（タッチしやすい大きさ）。
test('simple mobile add drawer keeps advanced controls in advanced mode @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  scenario.capabilities.features.push(
    'workspace_file_upload',
    'workspace_qualified_rest_core',
  );
  scenario.capabilities.workspaces = [
    { id: 'primary', cwd: scenario.workspaceCwd, primary: true, trusted: true },
  ];
  const daemon = await installScenario(page, scenario, testInfo);
  await page.goto(
    `/e2e/composer-layout-harness.html?composerVariant=simple&tags=false&sessionId=${scenario.sessionId}`,
  );
  await completeReplay(page, daemon, scenario.sessionId);
  const composer = page.locator('[data-web-shell-composer]');
  await expect(composer.locator('[data-web-shell-model-button]')).toHaveCount(
    0,
  );
  await composer.getByTestId('composer-add-menu-trigger').tap();
  const drawer = page.locator('[data-web-shell-mobile-add-menu]');
  await expect(drawer).toBeVisible();
  await expect(drawer.locator('[data-web-shell-model-button]')).toHaveCount(0);
  await expect(drawer.locator('[data-web-shell-mode-button]')).toHaveCount(0);
  expect(
    await drawer.getByRole('button').evaluateAll((buttons) =>
      buttons
        .filter((button) => button.textContent?.trim())
        .map(
          (button) =>
            button.getAttribute('aria-label') ?? button.textContent?.trim(),
        )
        .filter(Boolean),
    ),
  ).toEqual([
    'Photos',
    'Take photo',
    'Attach files',
    'Upload to workspace',
    'Reference file',
    'Extensions',
    'MCP',
    'Skills',
  ]);
  await expect(
    drawer
      .getByTestId('composer-add-menu-reference-file')
      .getByText('Reference file', { exact: true }),
  ).toBeVisible();
  await drawer.getByRole('button', { name: /^close$/i }).tap();
  await composer.locator('[data-web-shell-composer-expand]').tap();
  await expect(composer).toHaveAttribute(
    'data-web-shell-composer-variant',
    'default',
  );
  const model = composer.locator('[data-web-shell-model-button]');
  await expect(model).toBeVisible();
  await expect(composer.locator('[data-web-shell-mode-button]')).toBeVisible();
  await model.tap();
  const picker = page.locator('[data-web-shell-model-sheet]');
  await expect(picker).toBeVisible();
  await expect
    .poll(() =>
      picker.evaluate((element) => element.contains(document.activeElement)),
    )
    .toBe(true);
  await expect(picker.locator('input[type="search"]')).not.toBeFocused();
  const modelLabel = picker
    .locator('[data-model-id] [class*="dropdownItemLabel"]')
    .first();
  await expect(modelLabel).toHaveCSS('white-space', 'normal');
  const labelWidth = await modelLabel.evaluate((element) => ({
    client: element.clientWidth,
    scroll: element.scrollWidth,
  }));
  expect(labelWidth.scroll).toBeLessThanOrEqual(labelWidth.client + 1);
  await picker
    .getByRole('button', { name: 'Qwen Test Alt', exact: true })
    .tap();
  await expect.poll(() => daemon.modelRequests().length).toBe(1);
  await expect(picker).toBeVisible();
  await picker.getByRole('button', { name: 'Done', exact: true }).tap();
  await expect(picker).toBeHidden();
  await expect(model).toBeFocused();
  await composer.getByTestId('composer-add-menu-trigger').tap();
  await expect(drawer).toBeVisible();
  const rows = drawer.locator('[data-vaul-no-drag] button');
  const layout = await rows.evaluateAll((buttons) =>
    buttons.map((button) => ({
      minHeight: getComputedStyle(button).minHeight,
      hasIcon: Boolean(
        button.querySelector(':scope > span[aria-hidden="true"]'),
      ),
    })),
  );
  expect(layout.length).toBeGreaterThan(8);
  expect(layout.every((row) => row.minHeight === '52px' && row.hasIcon)).toBe(
    true,
  );
});

// 【補足】利用できないモデル（未認証など）をシート内でタップすると「Authorize（認可）」ボタン付きのヒントが出る。
// そのボタンが画面内に完全に収まり、タップするとクリックイベントが届き、シートは閉じないことを検証する。
// settings-harness.html の unavailableModels=1 で、利用不可モデル（qwen-max）を含む状態を作る。
// disabled 要素なので tap({ force: true }) で操作可能性チェックを飛ばしてタップしている。
test('keeps the unavailable-model authorize action reachable inside the mobile sheet @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  const params = new URLSearchParams({
    sessionId: scenario.sessionId,
    theme: 'dark',
    sidebar: 'false',
    unavailableModels: '1',
    unavailableMount: '1',
  });
  await page.goto(`/e2e/settings-harness.html?${params}`);
  await completeReplay(page, daemon, scenario.sessionId);
  await page.locator('[data-web-shell-model-button]').tap();
  const sheet = page.locator('[data-web-shell-model-sheet]');
  await expect(sheet).toBeVisible();
  const modelSection = sheet.locator('[data-web-shell-model-submenu-trigger]');
  if (await modelSection.count()) await modelSection.tap();
  const disabled = sheet.locator(
    '[data-web-shell-unavailable-model][data-model-id="qwen-max"]',
  );
  await expect(disabled).toBeVisible();
  await expect(disabled).toBeInViewport({ ratio: 1 });
  await disabled.tap({ force: true });
  const hint = page.locator('[data-web-shell-unavailable-model-tooltip]');
  const authorize = hint.getByRole('button', { name: 'Authorize' });
  await expect(authorize).toBeVisible();
  await hint.evaluate(async (element) => {
    await Promise.all(
      element
        .getAnimations({ subtree: true })
        .map((animation) => animation.finished.catch(() => undefined)),
    );
  });
  const box = (await authorize.boundingBox())!;
  const viewport = page.viewportSize()!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
  expect(box.y + box.height).toBeLessThanOrEqual(viewport.height);
  await page.screenshot({
    path: testInfo.outputPath('unavailable-authorize-mobile.png'),
  });
  await authorize.evaluate((button) => {
    button.addEventListener('click', () => {
      document.documentElement.dataset.authorizeClicked = 'true';
    });
  });
  await authorize.tap();
  await expect(page.locator('html')).toHaveAttribute(
    'data-authorize-clicked',
    'true',
  );
  await expect(sheet).toBeVisible();
});

// 【補足】モデル選択シート内の各操作対象が、タッチ操作の推奨最小サイズ 44px 以上あることを検証する。
// 対象: 推論努力（reasoning effort）の行、Thinking（思考）切替スイッチ、Done ボタン、モデル一覧の各行、
// 検索欄、モデル再読込ボタン。さらに横向きタブレット（1024x768）でも検索欄が 44px 以上・文字 16px 以上
// （iOS は 16px 未満の入力欄にフォーカスすると画面を自動拡大してしまうため）であることを確認する。
test('model sheet rows and search field stay touch-sized, including on a tablet @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  scenario.capabilities.features.push('workspace_model_reload');
  scenario.state.configOptions = [
    {
      id: 'reasoning_effort',
      name: 'Reasoning effort',
      type: 'select',
      currentValue: 'high',
      options: [
        { value: 'none', name: 'Thinking off' },
        { value: 'low', name: 'Low' },
        { value: 'high', name: 'High' },
      ],
      _meta: { 'qwenCode/reasoning': { defaultEffort: 'high' } },
    },
  ];
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoSession(page, scenario, daemon);

  await page.locator('[data-web-shell-model-button]').tap();
  const sheet = page.locator('[data-web-shell-model-sheet]');
  await expect(sheet).toBeVisible();

  const heightsOf = (locator: ReturnType<typeof page.locator>) =>
    locator.evaluateAll((nodes) =>
      nodes.map((node) => node.getBoundingClientRect().height),
    );

  const effortRows = sheet.locator('[data-web-shell-effort]');
  await expect(effortRows.first()).toBeVisible();
  const effortHeights = await heightsOf(effortRows);
  expect(effortHeights.length).toBeGreaterThan(0);
  for (const height of effortHeights) {
    expect(height).toBeGreaterThanOrEqual(44);
  }

  // The Thinking row is a plain div; the switch inside it is the control, so
  // its own hit rect has to reach 44px. Tap 11px above the track — outside the
  // primitive's 8px pad, inside the sheet's 13px one — and require a toggle.
  // The drawer slides up from below the fold. Coordinate-based taps must wait
  // for it to arrive, or they land on whatever scrolled past that point.
  //
  // 日本語
  // Thinking の行はただの div で、操作対象はその中のスイッチなので、スイッチ自身のタッチ判定領域（hit rect）が
  // 44px に達する必要がある。スイッチのつまみの通り道（track）の 11px 上をタップする。これは部品標準の 8px の
  // 余白（pad）の外側で、シートが指定する 13px の余白の内側にあたり、そこで切り替わることを要求する。
  // ドロワーは画面下から滑り上がってくるので、座標指定のタップは到着を待たないと、その位置を通過中の
  // 別の要素に当たってしまう。
  // 【補足】そのため 120ms 間隔でシートの y 座標を測り、動かなくなるまで expect.poll() で待っている。
  await expect
    .poll(async () => {
      const first = (await sheet.boundingBox())!.y;
      await page.waitForTimeout(120);
      return (await sheet.boundingBox())!.y === first;
    })
    .toBe(true);

  const thinking = sheet.locator('[data-web-shell-thinking-toggle]');
  await expect(thinking).toBeVisible();
  // The reasoning controls arrive asynchronously and the switch is disabled
  // until they do. Anchor on the fixture's settled value (high) rather than
  // on whatever the switch happens to read mid-hydration.
  //
  // 日本語
  // 推論コントロールの設定値は非同期に届き、届くまでスイッチは無効になっている。初期化途中（hydration 中）に
  // スイッチがたまたま示す値ではなく、フィクスチャの確定値（high）が反映されたことを基準に待つ。
  await expect(sheet.locator('[data-web-shell-effort="high"]')).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(thinking).toBeEnabled();
  await expect(thinking).toHaveAttribute('data-state', 'checked');
  const pad = await thinking.evaluate((node) =>
    parseFloat(getComputedStyle(node, '::after').insetBlockStart),
  );
  const track = (await thinking.boundingBox())!;
  // The hit rect, not the pad constant: a smaller switch track must not
  // shrink the target below 44px while the pad still reads 13.
  // （訳）余白の定数ではなく判定領域そのものを検証する。余白が 13 のままでもスイッチの track が小さくなれば、
  // タッチ対象は 44px を下回ってしまうため。
  // 【補足】::after 疑似要素の inset-block-start（負の値）が余白にあたり、track の高さ + 上下の余白 で判定領域を計算する。
  expect(track.height + 2 * Math.abs(pad)).toBeGreaterThanOrEqual(44);
  const thinkingRow = sheet.locator('[data-web-shell-thinking-row]');
  expect((await thinkingRow.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  const hit = await page.evaluate(
    ([x, y]) => {
      const el = document.elementFromPoint(x as number, y as number);
      return el?.closest('[data-web-shell-thinking-toggle]')
        ? 'switch'
        : (el?.outerHTML.slice(0, 160) ?? 'none');
    },
    [track.x + track.width / 2, track.y - 11],
  );
  expect(hit).toBe('switch');
  await page.touchscreen.tap(track.x + track.width / 2, track.y - 11);
  await expect.poll(() => daemon.configOptionRequests().length).toBe(1);
  // The toggle's own payload, not an effort row's: turning Thinking off sends
  // 'none'. An effort row would have sent 'low' or 'high'.
  // （訳）推論努力の行ではなくスイッチ自身が送った内容であることを確認する。Thinking をオフにすると 'none' を送る。
  // 推論努力の行をタップしていたなら 'low' か 'high' が送られていたはず。
  expect(daemon.configOptionRequests()[0]!.body).toEqual({
    configId: 'reasoning_effort',
    value: 'none',
    persist: true,
  });

  const done = sheet.locator('[data-web-shell-model-sheet-done]');
  await expect(done).toBeVisible();
  const doneBox = (await done.boundingBox())!;
  expect(doneBox.height).toBeGreaterThanOrEqual(44);

  const section = sheet.locator('[data-web-shell-model-submenu-trigger]');
  // The section row carries its own taller floor; the row rule must not
  // shrink it.
  // （訳）セクション行は独自に高めの最小高さ（48px）を持つ。一般の行に対するルールがそれを縮めてはならない。
  expect((await section.boundingBox())!.height).toBeGreaterThanOrEqual(48);
  await section.tap();
  const rows = sheet.locator('[data-model-id]');
  await expect(rows.first()).toBeVisible();
  const rowHeights = await heightsOf(rows);
  expect(rowHeights.length).toBeGreaterThan(0);
  for (const height of rowHeights) {
    expect(height).toBeGreaterThanOrEqual(44);
  }

  const search = sheet.locator('input[type="search"]');
  await expect(search).toBeVisible();
  // Measured at the phone width too: a later 'md:h-11' would keep the tablet
  // assertion green while putting the phone back at 32px.
  // （訳）スマートフォン幅でも測る。後から 'md:h-11'（md ブレークポイント以上でだけ高さ 44px）にすると、
  // タブレットの検証は通ったままスマートフォンでは 32px に戻ってしまうため。
  expect((await search.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  const refresh = sheet.getByRole('button', {
    name: 'Refresh models',
    exact: true,
  });
  await expect(refresh).toBeVisible();
  const refreshBox = (await refresh.boundingBox())!;
  expect(refreshBox.width).toBeGreaterThanOrEqual(44);
  expect(refreshBox.height).toBeGreaterThanOrEqual(44);

  // A landscape tablet still matches the coarse-pointer half of the sheet
  // query, but now also matches the Input's md: breakpoint.
  // （訳）横向きのタブレットでも、シートのメディアクエリのうち coarse pointer（指操作）の条件には一致したままだが、
  // 今度は Input 部品の md: ブレークポイントにも一致するようになる。
  await page.setViewportSize({ width: 1024, height: 768 });
  await expect(search).toBeVisible();
  const fontSize = await search.evaluate((node) =>
    parseFloat(getComputedStyle(node).fontSize),
  );
  expect(fontSize).toBeGreaterThanOrEqual(16);
  expect((await search.boundingBox())!.height).toBeGreaterThanOrEqual(44);
});

// 【補足】シンプル版⇔詳細版の切替で、入力中の下書き・添付ファイルが失われないことを検証する。
// - navigator.mediaDevices.getUserMedia を永遠に解決しない Promise に差し替え、マイク権限ダイアログ等を発生させずに
//   音声入力ボタンを表示させる（voice_transcribe 機能を有効化）。
// - 空のときはシンプル版で [モード切替][マイク] の順、詳細版で [モード切替][マイク][送信] の順に並ぶ（重なりなし）。
// - 入力するとマイクが消え送信ボタンが出る。添付を付けた状態で切り替えても、textarea 要素が同一のまま
//   （作り直されていない）で、値と添付一覧が変わらない。切替時にメニューやダイアログが開かないこと。
// - 最後に添付を外して送信し、下書きの文字列が送信内容に含まれることを確認する。
test('simple mobile composer switches directly to advanced mode without losing its draft or attachments @smoke', async ({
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
  const daemon = await installScenario(page, scenario, testInfo);
  await page.goto(
    `/e2e/composer-layout-harness.html?composerVariant=simple&tags=false&sessionId=${scenario.sessionId}`,
  );
  await completeReplay(page, daemon, scenario.sessionId);
  const composer = page.locator('[data-web-shell-composer]');
  const textarea = composer.locator(COMPOSER_TEXTAREA);
  const microphone = composer.getByRole('button', {
    name: 'Start voice dictation',
    exact: true,
  });
  const modeButton = composer.locator(
    '[data-web-shell-composer-expand], [data-web-shell-composer-collapse]',
  );
  const send = composer.locator('[data-web-shell-composer-submit]');
  await expect(modeButton).toHaveAccessibleName('Switch to advanced mode');
  await expect(microphone).toBeVisible();
  await expect(send).toBeHidden();
  const modeBox = (await modeButton.boundingBox())!;
  const micBox = (await microphone.boundingBox())!;
  expect(modeBox.x + modeBox.width).toBeLessThanOrEqual(micBox.x);
  await expect(
    modeButton.locator('..').locator('button:visible').last(),
  ).toHaveAccessibleName('Start voice dictation');

  await modeButton.tap();
  await expect(modeButton).toHaveAccessibleName('Switch to simple mode');
  await expect(composer).toHaveAttribute(
    'data-web-shell-composer-variant',
    'default',
  );
  await expect(microphone).toBeVisible();
  await expect(send).toBeVisible();
  await expect(send).toBeDisabled();
  const advancedModeBox = (await modeButton.boundingBox())!;
  const advancedMicBox = (await microphone.boundingBox())!;
  const advancedSendBox = (await send.boundingBox())!;
  expect(advancedModeBox.x + advancedModeBox.width).toBeLessThanOrEqual(
    advancedMicBox.x,
  );
  expect(advancedMicBox.x + advancedMicBox.width).toBeLessThanOrEqual(
    advancedSendBox.x,
  );
  expect(
    advancedSendBox.x - advancedMicBox.x - advancedMicBox.width,
  ).toBeLessThanOrEqual(12);
  await expect(
    modeButton.locator('..').locator('button:visible').last(),
  ).toHaveAttribute('data-web-shell-composer-submit');
  await expect(page.getByRole('menu')).toHaveCount(0);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await modeButton.tap();
  await expect(modeButton).toHaveAccessibleName('Switch to advanced mode');

  await textarea.fill('保留中文草稿和附件');
  await expect(microphone).toBeHidden();
  await expect(send).toBeVisible();
  const typedModeBox = (await modeButton.boundingBox())!;
  const sendBox = (await send.boundingBox())!;
  expect(typedModeBox.x + typedModeBox.width).toBeLessThanOrEqual(sendBox.x);
  await expect(
    modeButton.locator('..').locator('button:visible').last(),
  ).toHaveAttribute('data-web-shell-composer-submit');
  await composer
    .locator('input[type="file"]')
    .last()
    .setInputFiles({
      name: 'retained-note.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('retained attachment'),
    });
  const attachments = composer.locator('[data-web-shell-composer-attachments]');
  await expect(attachments).toBeVisible();
  const textareaNode = (await textarea.elementHandle())!;
  const attachmentText = await attachments.textContent();
  await expect(composer).toHaveAttribute(
    'data-web-shell-composer-variant',
    'simple',
  );

  await modeButton.tap();
  await expect(composer).toHaveAttribute(
    'data-web-shell-composer-variant',
    'default',
  );
  await expect(
    composer.locator('[data-web-shell-mobile-editing-actions]'),
  ).toBeVisible();
  await expect(composer.locator('[data-web-shell-model-button]')).toBeVisible();
  await expect(modeButton).toHaveAccessibleName('Switch to simple mode');
  await expect(microphone).toBeVisible();
  await expect(send).toBeVisible();
  await expect(
    modeButton.locator('..').locator('button:visible').last(),
  ).toHaveAttribute('data-web-shell-composer-submit');
  await expect(page.getByRole('menu')).toHaveCount(0);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.locator('[data-web-shell-expanded-editor]')).toHaveCount(0);
  await expect(textarea).toHaveValue('保留中文草稿和附件');
  expect(
    await textareaNode.evaluate(
      (node) =>
        node ===
        document.querySelector('textarea[data-web-shell-composer-editor]'),
    ),
  ).toBe(true);
  expect(await attachments.textContent()).toBe(attachmentText);

  await modeButton.tap();
  await expect(composer).toHaveAttribute(
    'data-web-shell-composer-variant',
    'simple',
  );
  await expect(
    composer.locator('[data-web-shell-mobile-editing-actions]'),
  ).toHaveCount(0);
  await expect(textarea).toHaveValue('保留中文草稿和附件');
  await expect(modeButton).toHaveAccessibleName('Switch to advanced mode');
  await expect(page.getByRole('menu')).toHaveCount(0);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(
    await textareaNode.evaluate(
      (node) =>
        node ===
        document.querySelector('textarea[data-web-shell-composer-editor]'),
    ),
  ).toBe(true);
  expect(await attachments.textContent()).toBe(attachmentText);

  await composer
    .getByRole('button', { name: 'Remove retained-note.txt', exact: true })
    .tap();
  await expect(attachments).toHaveCount(0);
  await composer.locator('[data-web-shell-composer-submit]').tap();
  await expect.poll(() => daemon.promptRequests().length).toBe(1);
  const submitted = JSON.stringify(firstRequestBody(daemon.promptRequests()));
  expect(submitted).toContain('保留中文草稿和附件');
  await expect(textarea).toHaveValue('');
  await expect(attachments).toHaveCount(0);
});

// 【補足】詳細版でシェルモード（入力をターミナルコマンドとして実行するモード。先頭に '!' が付く）にしてから
// シンプル版に戻すと、シェルモードは解除され、下書きは通常のチャットとして送信されることを検証する。
// /shell API への要求は page.route() で記録し、0 件であること（コマンドとして実行されていない）を確認する。
// expect.soft() は失敗してもテストを即中断せず、最後にまとめて失敗として報告するアサーション。
test('switching to simple mode exits Shell before sending the retained draft @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  const shellRequests: string[] = [];
  await page.route(/\/shell\/?(?:\?|$)/, async (route) => {
    shellRequests.push(route.request().url());
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        exitCode: 0,
        output: 'Fixture only',
        aborted: false,
      }),
    });
  });
  await page.goto(
    `/e2e/composer-layout-harness.html?composerVariant=simple&tags=false&sessionId=${scenario.sessionId}`,
  );
  await completeReplay(page, daemon, scenario.sessionId);
  const composer = page.locator('[data-web-shell-composer]');
  const textarea = composer.locator(COMPOSER_TEXTAREA);
  const shellPrefix = textarea.locator('..').getByText('!', { exact: true });
  await expect(textarea).toBeVisible();
  const original = await textarea.elementHandle();
  const placeholder = await textarea.getAttribute('placeholder');
  const draft = '保留普通聊天草稿';
  await textarea.fill(draft);
  await composer.locator('[data-web-shell-composer-expand]').tap();
  await expect(composer).toHaveAttribute(
    'data-web-shell-composer-variant',
    'default',
  );
  await composer.getByTestId('composer-add-menu-trigger').tap();
  const drawer = page.locator('[data-web-shell-mobile-add-menu]');
  await drawer.getByRole('button', { name: 'Shell mode', exact: true }).tap();
  await expect(drawer).toBeHidden();
  await expect(textarea).toHaveAttribute(
    'placeholder',
    'Enter terminal command',
  );
  await expect(shellPrefix).toBeVisible();
  await composer.locator('[data-web-shell-composer-collapse]').tap();
  await expect(composer).toHaveAttribute(
    'data-web-shell-composer-variant',
    'simple',
  );
  await expect(textarea).toHaveValue(draft);
  expect(
    await textarea.evaluate((node, before) => node === before, original),
  ).toBe(true);
  expect.soft(await textarea.getAttribute('placeholder')).toBe(placeholder);
  expect.soft(await shellPrefix.count()).toBe(0);
  await composer.locator('[data-web-shell-composer-submit]').tap();
  await expect
    .poll(() => daemon.promptRequests().length + shellRequests.length)
    .toBe(1);
  expect(shellRequests).toEqual([]);
  expect(daemon.promptRequests()).toHaveLength(1);
  expectPromptBodyToContainText(
    firstRequestBody(daemon.promptRequests()),
    draft,
  );
  await expect(textarea).toHaveValue('');
});

// 【補足】タッチ端末の通常のセッション画面でも、入力欄が CodeMirror ではなく textarea で描画されることの基本確認。
test('renders the textarea backend instead of CodeMirror on touch devices', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);

  await gotoSession(page, scenario, daemon);

  await expect(page.locator(COMPOSER_TEXTAREA)).toBeVisible();
  await expect(page.locator('.cm-editor')).toHaveCount(0);
});

// 【補足】空セッションの welcome 画面で、textarea 版入力欄が正しく配置され、タップして入力できることを検証する。
// キーボードが出ていない状態では、data-visual-viewport-occluded 属性が付かず、CSS 変数
// --web-shell-visual-viewport-inset-bottom が 0px で、ヘッダー〜フッターのまとまりが画面の縦中央（誤差 20px 未満）にある。
test('anchors the empty mobile composer with the textarea backend', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  await installScenario(page, scenario, testInfo);

  await gotoEmptyMobileWelcomeHarness(page);
  const textarea = page.locator(COMPOSER_TEXTAREA);
  await expect(textarea).toBeVisible();
  await expect(page.locator('.cm-editor')).toHaveCount(0);
  await expectEmptyMobileWelcomeChromeVisible(page);

  const layout = await emptyMobileComposerLayout(page);
  expectEmptyMobileComposerAnchored(layout);

  // The bottom-anchored compact layout above is gated on the visual viewport
  // actually being occluded. With no keyboard open the group must stay
  // vertically centred, so this pins the `inset > 0` half of the toggle:
  // forcing the attribute on would bottom-anchor a phone that has no keyboard.
  //
  // 日本語
  // 上の「下端に寄せたコンパクトなレイアウト」は、visual viewport が実際に（キーボードで）隠されているときだけ
  // 有効になる。キーボードが開いていなければまとまりは縦中央に留まらなければならない。つまりここでは切替条件のうち
  // `inset > 0` の側を固定的に検証している。属性を常に付けてしまうと、キーボードの無い端末でも下端寄せになってしまう。
  const unoccluded = await page
    .getByTestId('chat-pane-container')
    .evaluate((chatPane) => {
      const root = document.querySelector('[data-web-shell-root]');
      const pane = chatPane.getBoundingClientRect();
      const header = chatPane
        .querySelector('[data-e2e-mobile-welcome-header]')!
        .getBoundingClientRect();
      const composer = chatPane
        .querySelector('[data-web-shell-composer-surface]')!
        .getBoundingClientRect();
      return {
        occluded: root?.hasAttribute('data-visual-viewport-occluded') ?? null,
        inset: root
          ? getComputedStyle(root).getPropertyValue(
              '--web-shell-visual-viewport-inset-bottom',
            )
          : null,
        paneTop: pane.top,
        paneBottom: pane.bottom,
        headerTop: header.top,
        headerBottom: header.bottom,
        composerTop: composer.top,
        composerBottom: composer.bottom,
        footerBottom:
          chatPane
            .querySelector('[data-e2e-mobile-welcome-footer]')
            ?.getBoundingClientRect().bottom ?? null,
      };
    });
  expect(unoccluded.occluded).toBe(false);
  expect(unoccluded.inset).toBe('0px');
  const paneCentre = (unoccluded.paneTop + unoccluded.paneBottom) / 2;
  const groupCentre =
    (unoccluded.headerTop +
      (unoccluded.footerBottom ?? unoccluded.headerBottom)) /
    2;
  expect(Math.abs(groupCentre - paneCentre)).toBeLessThan(20);

  await textarea.tap();
  await textarea.fill('Composer remains interactive on touch devices');
  await expect(textarea).toHaveValue(
    'Composer remains interactive on touch devices',
  );
});

// 【補足】visualViewport の resize イベントが来ず、window の resize だけが来るブラウザでも、
// キーボード分の下端余白（inset）を再計算できることを検証する。
// 1. 疑似キーボードを開いて inset が 0 より大きくなることを確認。
// 2. __setTestSoftwareKeyboardSilently(false) で visualViewport のイベントを出さずに閉じ、window の resize だけを発火。
// 3. inset が 0px に戻れば、window resize のリスナーでも再計算できている。
test('recomputes the inset from a window resize the visual viewport never emits', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  await installScenario(page, scenario, testInfo);
  await installTestSoftwareKeyboard(page);
  await gotoEmptyMobileWelcomeHarness(page);

  const inset = () =>
    page.evaluate(() =>
      getComputedStyle(
        document.querySelector('[data-web-shell-root]') as HTMLElement,
      )
        .getPropertyValue('--web-shell-visual-viewport-inset-bottom')
        .trim(),
    );

  await setTestSoftwareKeyboard(page, true);
  await expect.poll(inset).not.toBe('0px');
  const occludedInset = await inset();
  expect(Number.parseFloat(occludedInset)).toBeGreaterThan(0);

  // The keyboard state changes and the viewport stays silent; only the window
  // resize below can deliver the new geometry to the shell.
  // （訳）キーボードの状態は変わるが visual viewport は何も通知しない。新しい寸法をシェルに届けられるのは、
  // 下の window の resize イベントだけである。
  await page.evaluate(() => {
    (
      window as typeof window & {
        __setTestSoftwareKeyboardSilently: (visible: boolean) => void;
      }
    ).__setTestSoftwareKeyboardSilently(false);
    window.dispatchEvent(new Event('resize'));
  });

  await expect.poll(inset).toBe('0px');
});

// 【補足】ソフトウェアキーボードが開いた状態で、送信ボタンを「1 回のタップ」で送信できることを検証する。
// 背景: タップするとまず入力欄のフォーカスが外れてキーボードが閉じ、レイアウトが動いて送信ボタンの位置がずれると、
// pointerdown と click が別の場所で起きて 1 回目のタップが空振りすることがある。
// 手順:
// 1. installTapGeometry() で、送信ボタン/入力欄に対するポインター・クリック・フォーカス系イベントをキャプチャ段階
//    （addEventListener の第 3 引数 true）で記録する。各イベント時点の送信ボタンの top 座標も残す。
// 2. welcome 画面で入力 → キーボード表示 → 送信ボタンをタップ。送信要求が 1 件届く。
// 3. 送信ボタンへのイベントが pointerdown → click の順に揃い、両時点でボタンの top が同じ（動いていない）こと。
// 4. セッション画面へ遷移し、応答完了後のフォローアップ入力でも同じことを確認する。
// takeTapGeometry() の splice(0) は配列の中身を全部取り出して空にする（次の計測と混ざらないように）。
// 記録したイベントは testInfo.attach() でテストレポートに JSON として添付される。
test('submits welcome and follow-up prompts on the first tap above a software keyboard @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await installTestSoftwareKeyboard(page);
  await page.goto('/?language=en');
  const installTapGeometry = () =>
    page.evaluate(() => {
      type TapEvent = {
        type: string;
        target: string;
        active: string;
        top: number | null;
        viewportHeight: number;
      };
      const events: TapEvent[] = [];
      (
        window as typeof window & { __sendTapGeometry: TapEvent[] }
      ).__sendTapGeometry = events;
      for (const type of [
        'pointerdown',
        'mousedown',
        'pointerup',
        'mouseup',
        'click',
        'focusout',
        'focusin',
      ]) {
        document.addEventListener(
          type,
          (event) => {
            if (!(event.target instanceof Element)) return;
            const send = event.target.closest(
              '[data-web-shell-composer-submit]',
            );
            const editor = event.target.closest(
              '[data-web-shell-composer-editor]',
            );
            if (!send && !editor) return;
            const currentSend = document.querySelector(
              '[data-web-shell-composer-submit]',
            );
            events.push({
              type,
              target: send ? 'send' : 'editor',
              active: document.activeElement?.tagName ?? 'none',
              top: currentSend?.getBoundingClientRect().top ?? null,
              viewportHeight: window.visualViewport?.height ?? -1,
            });
          },
          true,
        );
      }
    });
  const takeTapGeometry = () =>
    page.evaluate(() => {
      const state = window as typeof window & {
        __sendTapGeometry: Array<{
          type: string;
          target: string;
          active: string;
          top: number | null;
          viewportHeight: number;
        }>;
      };
      return state.__sendTapGeometry.splice(0);
    });

  await installTapGeometry();
  const welcome = page.locator(COMPOSER_TEXTAREA);
  await welcome.tap();
  await welcome.fill('hi');
  await expect(welcome).toBeFocused();
  await setTestSoftwareKeyboard(page, true);
  await expectUncoveredStableSend(page, testInfo, 'welcome');
  const welcomeEvents = await takeTapGeometry();
  await testInfo.attach('welcome-tap-events', {
    body: JSON.stringify(welcomeEvents, null, 2),
    contentType: 'application/json',
  });
  await expect.poll(() => daemon.promptRequests().length).toBe(1);
  expect(JSON.stringify(daemon.promptRequests()[0]?.body)).toContain('hi');
  const welcomeSendEvents = welcomeEvents.filter(
    ({ target, type }) =>
      target === 'send' && (type === 'pointerdown' || type === 'click'),
  );
  expect(welcomeSendEvents.map(({ type }) => type)).toEqual([
    'pointerdown',
    'click',
  ]);
  expect(welcomeSendEvents[0]?.top).toBe(welcomeSendEvents[1]?.top);

  await expect(page).toHaveURL(new RegExp(`/session/${scenario.sessionId}`));
  await daemon.sse.waitForConnection(scenario.sessionId);
  await expect(
    page.locator('[data-web-shell-composer-submit]'),
  ).toHaveAttribute('aria-label', 'Stop');
  await daemon.sendEvent(
    assistantTextEvent('Done.', { id: 100, sessionId: scenario.sessionId }),
  );
  await daemon.sendEvent(
    turnCompleteEvent('prompt-e2e', {
      id: 101,
      sessionId: scenario.sessionId,
    }),
  );
  await expect(
    page.locator('[data-web-shell-composer-submit]'),
  ).toHaveAttribute('aria-label', 'Send message');
  await installTapGeometry();
  const followUp = page.locator(COMPOSER_TEXTAREA);
  await expect(followUp).toBeVisible();
  await followUp.tap();
  await followUp.fill('follow up');
  await setTestSoftwareKeyboard(page, true);
  await expectUncoveredStableSend(page, testInfo, 'follow-up');
  const followUpEvents = await takeTapGeometry();
  await testInfo.attach('follow-up-tap-events', {
    body: JSON.stringify(followUpEvents, null, 2),
    contentType: 'application/json',
  });
  await expect.poll(() => daemon.promptRequests().length).toBe(2);
  expect(JSON.stringify(daemon.promptRequests()[1]?.body)).toContain(
    'follow up',
  );
  const followUpSendEvents = followUpEvents.filter(
    ({ target, type }) =>
      target === 'send' && (type === 'pointerdown' || type === 'click'),
  );
  expect(followUpSendEvents.map(({ type }) => type)).toEqual([
    'pointerdown',
    'click',
  ]);
  expect(followUpSendEvents[0]?.top).toBe(followUpSendEvents[1]?.top);
});

// 【補足】ホスト側が独自のフッターを差し込んだ welcome 画面（customFooter）で、キーボードが開いたとき:
// - CSS 変数 --web-shell-visual-viewport-inset-bottom が「画面の高さ − キーボード上端」になる。
// - ヘッダー → フッター → 入力欄 の順にペイン内に収まり、入力欄と送信ボタンがキーボードより上にある。
// - 送信ボタンを 1 回タップすれば送信できる。
test('keeps the custom-footer mobile welcome group inside the pane above a software keyboard @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await installTestSoftwareKeyboard(page);
  await gotoEmptyMobileWelcomeHarness(page, { customFooter: true });
  await expectEmptyMobileWelcomeChromeVisible(page);

  const textarea = page.locator(COMPOSER_TEXTAREA);
  await textarea.tap();
  await textarea.fill('custom footer welcome');
  await expect(textarea).toBeFocused();
  await setTestSoftwareKeyboard(page, true);

  const viewportHeight = page.viewportSize()!.height;
  const expectedInset = `${viewportHeight - TEST_KEYBOARD_TOP}px`;
  await expect
    .poll(() =>
      page
        .locator('[data-web-shell-root]')
        .evaluate((element) =>
          getComputedStyle(element)
            .getPropertyValue('--web-shell-visual-viewport-inset-bottom')
            .trim(),
        ),
    )
    .toBe(expectedInset);

  const layout = await measureWelcomeLayout(page);

  const screenshotPath = testInfo.outputPath(
    'custom-footer-welcome-keyboard-open.png',
  );
  await page.screenshot({ path: screenshotPath });
  await testInfo.attach('custom-footer-welcome-keyboard-open', {
    path: screenshotPath,
    contentType: 'image/png',
  });
  await testInfo.attach('custom-footer-welcome-layout', {
    body: JSON.stringify(layout, null, 2),
    contentType: 'application/json',
  });

  // The inset is reserved by the pane padding, so the whole shrink-to-content
  // welcome group must stay inside the pane instead of being displaced above
  // its `overflow: hidden` box by the inset a second time.
  //
  // 日本語
  // キーボード分の余白（inset）はペインの padding で確保済みなので、内容に合わせて縮む welcome のまとまり全体は
  // ペイン内に留まらなければならない。inset をもう一度適用して `overflow: hidden` の枠より上へ押し出してはいけない。
  expect(layout.headerTop).toBeGreaterThanOrEqual(layout.paneTop);
  expect(layout.headerBottom).toBeLessThanOrEqual(layout.welcomeFooterTop);
  expect(layout.welcomeFooterTop).toBeLessThanOrEqual(layout.composerTop);
  expect(layout.composerBottom).toBeLessThanOrEqual(layout.paneBottom);
  expect(layout.composerBottom).toBeLessThanOrEqual(TEST_KEYBOARD_TOP);
  expect(layout.sendBottom).toBeLessThanOrEqual(TEST_KEYBOARD_TOP);

  await expectUncoveredStableSend(page, testInfo, 'custom-footer-welcome');
  await expect.poll(() => daemon.promptRequests().length).toBe(1);
  expect(JSON.stringify(daemon.promptRequests()[0]?.body)).toContain(
    'custom footer welcome',
  );
});

// 【補足】welcome のフッターが高すぎて、キーボードで狭くなったペインに収まらない場合でも、
// 入力欄と送信ボタンはキーボードの上に残る（はみ出しは上方向に逃がす）ことを検証する。
test('keeps Send above the keyboard when the welcome footer outgrows the reduced pane @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await installTestSoftwareKeyboard(page);
  await gotoEmptyMobileWelcomeHarness(page, { customFooter: true });
  await expectEmptyMobileWelcomeChromeVisible(page);

  // Grow the host welcome footer until header + footer + composer no longer
  // fit the inset-reduced pane. A centred group would then overflow both ways
  // and leave Send under the keyboard; anchoring it to the bottom of the
  // padded content box sends the overflow upward instead.
  //
  // 日本語
  // ホストの welcome フッターを、ヘッダー＋フッター＋入力欄が inset で狭まったペインに収まらなくなるまで高くする。
  // まとまりを中央寄せにしていると上下両方向にはみ出し、送信ボタンがキーボードの下に隠れてしまう。
  // padding 付きの内容領域の下端に寄せれば、はみ出しは上方向に逃げる。
  await page
    .locator('[data-e2e-mobile-welcome-footer]:visible')
    .evaluate((element) => {
      (element as HTMLElement).style.minHeight = '360px';
    });

  const textarea = page.locator(COMPOSER_TEXTAREA);
  await textarea.tap();
  await textarea.fill('tall welcome footer');
  await expect(textarea).toBeFocused();
  await setTestSoftwareKeyboard(page, true);

  const layout = await measureWelcomeLayout(page);
  await testInfo.attach('tall-welcome-footer-layout', {
    body: JSON.stringify(layout, null, 2),
    contentType: 'application/json',
  });

  // The group demonstrably overflowed the content box (its top starts above
  // the pane), yet the composer stays on the reserved inset instead of
  // following the overflow below the keyboard.
  //
  // 日本語
  // まとまりは明らかに内容領域からはみ出している（上端がペインより上から始まる）が、それでも入力欄は
  // 確保された inset の上に留まり、はみ出しにつられてキーボードの下へ行ったりしない。
  expect(layout.headerTop).toBeLessThan(layout.paneTop);
  expect(layout.composerBottom).toBeLessThanOrEqual(TEST_KEYBOARD_TOP);
  expect(layout.sendBottom).toBeLessThanOrEqual(TEST_KEYBOARD_TOP);

  await expectUncoveredStableSend(page, testInfo, 'tall-welcome-footer');
  await expect.poll(() => daemon.promptRequests().length).toBe(1);
  expect(JSON.stringify(daemon.promptRequests()[0]?.body)).toContain(
    'tall welcome footer',
  );
});

// 【補足】幅 240px の極端に狭い画面で、音声入力中のツールバーが操作可能であることを検証する。
// 音声入力を始めると、モデルボタンや追加ボタン・編集用ボタン・Git ブランチ表示を隠し、
// 音声入力用ツールバー（表示中のボタンは 2 個）と送信ボタンだけを残して、狭い幅でも押せるようにする。
test('keeps voice controls reachable on an extra-narrow touch viewport @smoke', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 240, height: 700 });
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
  const daemon = await installScenario(page, scenario, testInfo);

  await gotoSession(page, scenario, daemon);
  const model = page.locator('[data-web-shell-model-button]');
  const add = page.getByRole('button', { name: 'Add to message' });
  const voice = page.getByRole('button', { name: 'Start voice dictation' });
  const send = page.locator('[data-web-shell-composer-submit]');
  await expect(model).toBeVisible();
  await expect(add).toBeVisible();
  await expect(voice).toBeVisible();
  await expect(send).toBeVisible();

  await voice.tap();

  const activeToolbar = page.locator('[data-mobile-voice-active="true"]');
  await expect(activeToolbar).toBeVisible();
  await expect(model).toBeHidden();
  await expect(add).toBeHidden();
  await expect(send).toBeVisible();
  await expect(activeToolbar.locator('button:visible')).toHaveCount(2);
  await expect(
    page.locator('[data-web-shell-mobile-editing-actions]'),
  ).toBeHidden();
  await expect(page.locator('[data-web-shell-git-branch]')).toBeHidden();
});

// 【補足】デスクトップで保存されたサイドバー幅（localStorage に 512px）が、モバイルのドロワー表示を壊さないことを検証する。
// - モバイルのドロワーではサイドバー幅を「ドロワー幅の 85%（220〜420px に制限）」にクランプし、ドロワーからはみ出さない。
// - 閉じるボタン（Collapse）で閉じられ、保存値 512 は上書きされない（デスクトップに戻ったときのために残す）。
// - 幅 700px では上限の 420px、1000px（デスクトップ相当）に広げても同一セッション内では 420px のまま。
test('keeps a persisted wide sidebar inside the mobile drawer and exposes close', async ({
  page,
}, testInfo) => {
  await page.addInitScript(
    ([key, width]) => {
      window.localStorage.setItem(key, width);
    },
    [SIDEBAR_WIDTH_STORAGE_KEY, '512'] as const,
  );
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);

  await gotoSession(page, scenario, daemon);
  await page.getByRole('button', { name: 'Toggle menu' }).tap();

  const drawer = page.getByRole('dialog', { name: 'Workspace sidebar' });
  const sidebar = page.getByRole('complementary', {
    name: 'Workspace sidebar',
  });
  await expect(drawer).toBeVisible();
  await expect(sidebar).toBeVisible();
  const { drawerWidth, sidebarWidth } = await sidebar.evaluate((element) => ({
    drawerWidth: element.parentElement?.getBoundingClientRect().width ?? 0,
    sidebarWidth: element.getBoundingClientRect().width,
  }));
  expect(sidebarWidth).toBeCloseTo(
    Math.min(Math.max(drawerWidth * 0.85, 220), 420),
    0,
  );
  expect(sidebarWidth).toBeLessThanOrEqual(drawerWidth);

  await page.screenshot({
    path: 'client/e2e/test-results/responsive-sidebar-drawer.png',
    fullPage: true,
  });
  await page.getByRole('button', { name: 'Collapse', exact: true }).tap();
  await expect(drawer).toBeHidden();
  await expect
    .poll(() =>
      page.evaluate(
        (key) => window.localStorage.getItem(key),
        SIDEBAR_WIDTH_STORAGE_KEY,
      ),
    )
    .toBe('512');

  await page.setViewportSize({ width: 700, height: 915 });
  await page.getByRole('button', { name: 'Toggle menu' }).click();
  await expect(drawer).toBeVisible();
  await expect
    .poll(() =>
      sidebar.evaluate((element) => element.getBoundingClientRect().width),
    )
    .toBeCloseTo(420, 0);
  await page.getByRole('button', { name: 'Collapse', exact: true }).click();
  await expect(drawer).toBeHidden();

  await page.setViewportSize({ width: 1000, height: 915 });
  await expect(sidebar).toBeVisible();
  // Width stays at the mobile-mount clamp: resize re-clamping only shrinks
  // within a session, and the drawer never expands toward the persisted 512.
  // （訳）幅はモバイルで表示したときのクランプ値のままになる。リサイズ時の再クランプはセッション中は縮める方向にしか働かず、
  // 保存された 512 に向かって広がることはない。
  await expect
    .poll(() =>
      sidebar.evaluate((element) => element.getBoundingClientRect().width),
    )
    .toBeCloseTo(420, 0);
});

// 【補足】タップ → 入力 → 送信ボタン の流れが、デスクトップと共通のプロンプト送信処理を通ることの基本確認。
// 送信後に入力欄が空になり、SSE で返した応答がメッセージ一覧に表示される。
test('tap, type, and Send submit through the shared prompt pipeline', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);

  await gotoSession(page, scenario, daemon);
  const textarea = page.locator(COMPOSER_TEXTAREA);
  await textarea.tap();
  await page.keyboard.type('Ping from mobile');
  await expect(textarea).toHaveValue('Ping from mobile');

  const send = page.locator('[data-web-shell-composer-submit]');
  await expect(send).toBeEnabled();
  await send.tap();

  await expect.poll(() => daemon.promptRequests().length).toBe(1);
  expectPromptBodyToContainText(
    firstRequestBody(daemon.promptRequests()),
    'Ping from mobile',
  );
  await expect(textarea).toHaveValue('');

  await daemon.sse.split(assistantTextEvent('Pong from fake SSE', { id: 10 }));
  await daemon.sendEvent(turnCompleteEvent('prompt-mobile', { id: 11 }));
  await expect(page.locator('[data-web-shell-message-list]')).toContainText(
    'Pong from fake SSE',
  );
});

// 【補足】モバイルでは Enter キーは送信ではなく改行になること（ソフトウェアキーボードの改行キーで誤送信しないため）、
// そして textarea が 1 行内でスクロールするのではなく内容に合わせて高さが伸びることを検証する。
test('Enter inserts a newline and does not submit', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);

  await gotoSession(page, scenario, daemon);
  const textarea = page.locator(COMPOSER_TEXTAREA);
  await textarea.tap();
  await page.keyboard.type('line one');
  const singleLineHeight = (await textarea.boundingBox())!.height;
  await page.keyboard.press('Enter');
  await page.keyboard.type('line two');
  await page.keyboard.press('Enter');
  await page.keyboard.type('line three');

  await expect(textarea).toHaveValue('line one\nline two\nline three');
  expect(daemon.promptRequests()).toHaveLength(0);
  // The textarea auto-grows with its content instead of scrolling inside a
  // single visible line.
  // （訳）textarea は 1 行分の表示領域の中でスクロールするのではなく、内容に合わせて自動で高さが伸びる。
  await expect
    .poll(async () => (await textarea.boundingBox())!.height)
    .toBeGreaterThan(singleLineHeight);
});

test('keeps the textarea scrollable once content exceeds the height cap', async ({
  page,
}, testInfo) => {
  // Regression: the textarea is .editorArea's last child and used to inherit
  // `overflow: clip`, which pinned scrollTop to 0 once auto-grow hit the
  // CSS max-height — content beyond the cap became unreachable.
  //
  // 日本語
  // 回帰テスト: textarea は .editorArea の最後の子要素で、以前は `overflow: clip` を継承していた。そのため
  // 自動拡張が CSS の max-height に達すると scrollTop が 0 に固定され、上限を超えた内容に到達できなくなっていた。
  // 【補足】20 行入力して高さが上限（max-height 300px）で止まり、scrollTop を大きくすると最下部までスクロールできることを確認する。
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);

  await gotoSession(page, scenario, daemon);
  const textarea = page.locator(COMPOSER_TEXTAREA);
  await textarea.tap();
  const lines = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join(
    '\n',
  );
  await textarea.fill(lines);

  // Auto-grow stops at the cap…
  // （訳）自動拡張は上限で止まる…
  await expect
    .poll(async () => (await textarea.boundingBox())!.height)
    .toBeGreaterThan(250);
  const metrics = await textarea.evaluate((el) => {
    el.scrollTop = 10_000;
    return {
      clientHeight: el.clientHeight,
      scrollHeight: el.scrollHeight,
      scrollTop: el.scrollTop,
      maxHeight: getComputedStyle(el).maxHeight,
    };
  });
  expect(metrics.maxHeight).toBe('300px');
  expect((await textarea.boundingBox())!.height).toBeLessThanOrEqual(304);
  // …and the overflowing content stays reachable by scrolling.
  // （訳）…そしてはみ出した内容にはスクロールで到達できる。
  expect(metrics.scrollHeight).toBeGreaterThan(metrics.clientHeight);
  expect(metrics.scrollTop).toBeGreaterThan(0);
  expect(metrics.scrollTop).toBeGreaterThanOrEqual(
    metrics.scrollHeight - metrics.clientHeight - 2,
  );
});

test('slash commands typed as text still execute as commands', async ({
  page,
}, testInfo) => {
  // Typing out a slash command and tapping send executes it at the App layer
  // and dismisses the completion menu.
  // （訳）スラッシュコマンドを手入力して送信ボタンをタップすると、App 層でコマンドとして実行され、補完メニューは閉じる。
  // 【補足】/help はクライアント側で処理されるコマンドなので、ヘルプダイアログが開き、デーモンへのプロンプト送信は 0 件。
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);

  await gotoSession(page, scenario, daemon);
  const textarea = page.locator(COMPOSER_TEXTAREA);
  await textarea.tap();
  await page.keyboard.type('/help');
  await expect(page.locator('[data-web-shell-slash-menu]')).toBeVisible();
  await page.locator('[data-web-shell-composer-submit]').tap();

  await expect(page.locator('[data-web-shell-slash-menu]')).toBeHidden();
  await expect(page.getByRole('dialog', { name: 'Help' })).toBeVisible();
  expect(daemon.promptRequests()).toHaveLength(0);
  await expect(textarea).toHaveValue('');
});

// 【補足】タッチ用入力欄で '/' を打つとモバイル用スラッシュメニューが開き、スキルを選べることを検証する。
// - メニューは画面幅に収まり、入力欄より上に表示される（キーボードと重ならないように）。
// - 'ver' と続けて入力すると /verify-pr だけに絞り込まれる。
// - 選択すると入力欄が '/verify-pr '（末尾に空白）になり、フォーカスは入力欄に残り、送信はされない（引数を続けて入力できる）。
test('typing / in the touch composer opens the slash menu and selects a skill @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario({
    supportedCommands: {
      availableCommands: [
        {
          name: 'verify-pr',
          description: 'Verify a pull request end to end',
          input: { hint: '<pr>' },
          _meta: { source: 'skill' },
        },
        {
          name: 'review',
          description: 'Review changed code',
          _meta: { source: 'skill' },
        },
      ],
      availableSkills: ['verify-pr', 'review'],
    },
    skills: {
      skills: [
        {
          kind: 'skill',
          name: 'verify-pr',
          description: 'Verify a pull request end to end',
          argumentHint: '<pr>',
          level: 'project',
          status: 'ok',
          modelInvocable: true,
        },
        {
          kind: 'skill',
          name: 'review',
          description: 'Review changed code',
          level: 'bundled',
          status: 'ok',
          modelInvocable: true,
        },
      ],
    },
  });
  const daemon = await installScenario(page, scenario, testInfo);

  await gotoSession(page, scenario, daemon);
  const textarea = page.locator(COMPOSER_TEXTAREA);
  await textarea.tap();
  await page.keyboard.type('/');

  const menu = page.locator(
    '[data-web-shell-slash-menu][data-web-shell-mobile-slash-menu]',
  );
  await expect(menu).toBeVisible();
  const verifyOption = menu.getByRole('option', { name: /\/verify-pr/ });
  const reviewOption = menu.getByRole('option', { name: /\/review/ });
  await expect(verifyOption).toBeVisible();
  await expect(reviewOption).toBeVisible();

  const composerBox = await page
    .locator('[data-composer]')
    .first()
    .boundingBox();
  const menuBox = await menu.boundingBox();
  expect(composerBox).not.toBeNull();
  expect(menuBox).not.toBeNull();
  const viewportWidth = page.viewportSize()!.width;
  expect(menuBox!.x).toBeGreaterThanOrEqual(0);
  expect(menuBox!.x + menuBox!.width).toBeLessThanOrEqual(viewportWidth + 1);
  expect(menuBox!.y + menuBox!.height).toBeLessThanOrEqual(composerBox!.y + 2);

  await page.keyboard.type('ver');
  await expect(verifyOption).toBeVisible();
  await expect(reviewOption).toHaveCount(0);

  await verifyOption.tap();
  await expect(menu).toBeHidden();
  await expect(textarea).toHaveValue('/verify-pr ');
  await expect(textarea).toBeFocused();
  expect(daemon.promptRequests()).toHaveLength(0);
});

// 【補足】URL パラメーター ?composer=codemirror を付けると、タッチ端末でも CodeMirror 版入力欄を強制できる
// （不具合時の逃げ道 = escape hatch）ことを確認する。
test('?composer=codemirror escape hatch forces the CodeMirror path', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);

  await page.goto(
    `/session/${encodeURIComponent(scenario.sessionId)}?composer=codemirror`,
  );
  await expect(
    page.locator('[data-web-shell-root]:not([data-web-shell-gate])'),
  ).toBeVisible();
  await completeReplay(page, daemon, scenario.sessionId);

  await expect(page.locator('.cm-editor')).toBeVisible();
  await expect(page.locator(COMPOSER_TEXTAREA)).toHaveCount(0);
});

// The compact tier flex-shares the row down to a 24px floor at 240px and
// grows past 34px from 320px up; the regular tier keeps 34px keys.
//
// 日本語
// コンパクト段階では行の幅をキー同士で flex により分け合い、240px では最小 24px まで縮み、
// 320px 以上では 34px を超えて広がる。通常段階では 34px のキーを維持する。
// 【補足】画面幅に応じた「編集キー 1 個の最小幅」の期待値を返す。240px 以下→24、320px 以上→34、その間→26。
function minEditingKeyWidth(viewportWidth: number): number {
  if (viewportWidth <= 240) return 24;
  return viewportWidth >= 320 ? 34 : 26;
}

// 【補足】入力中に表示されるモバイル用の編集キー行（カーソル移動・展開・キーボードを隠す・入力履歴など 7 個）が、
// 各画面幅で 1 行に収まり、キーが最小幅・高さ 34px 以上を保ち、行やページが横にはみ出さないことを検証する。
// 絵文字（サロゲートペア）や改行を含む下書きで表示させる。最後に、入力履歴ボタンから
// 追加ドロワーを経由せず 1 タップで履歴検索が開くことも確認する。
for (const width of [390, 320, 310, 240]) {
  test(`editing row keeps all 7 editing keys on one row at ${width}px @smoke`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width, height: 844 });
    const scenario = createWebShellDaemonScenario();
    const daemon = await installScenario(page, scenario, testInfo);
    await gotoSession(page, scenario, daemon);
    const textarea = page.locator(COMPOSER_TEXTAREA);
    await textarea.fill('当前草稿 😀\nsecond line');
    const buttons = page
      .locator('[data-web-shell-mobile-editing-actions]')
      .getByRole('button');
    await expect(
      page.getByRole('button', { name: 'Expand editor', exact: true }),
    ).toHaveCount(1);
    await expect(
      page.getByRole('button', { name: 'Hide keyboard', exact: true }),
    ).toHaveCount(1);
    expect(await buttons.count()).toBe(7);
    const row = page.locator('[data-web-shell-mobile-editing-actions]');
    const rowBox = (await row.boundingBox())!;
    const boxes = await Promise.all(
      (await buttons.all()).map((button) => button.boundingBox()),
    );
    const firstY = boxes[0]!.y;
    for (const bounds of boxes) {
      expect(bounds).not.toBeNull();
      expect(bounds!.width).toBeGreaterThanOrEqual(minEditingKeyWidth(width));
      expect(bounds!.height).toBeGreaterThanOrEqual(34);
      expect(Math.abs(bounds!.y - firstY)).toBeLessThanOrEqual(1);
      expect(bounds!.x).toBeGreaterThanOrEqual(rowBox.x - 1);
      // Containment in the row, not just the viewport: a key that spills past
      // the composer box is still inside a 240px page.
      // （訳）ビューポート内かどうかではなく、行の中に収まっているかを確認する。入力欄の枠からはみ出したキーでも、
      // 240px のページの中には収まってしまうため。
      expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(
        rowBox.x + rowBox.width + 1,
      );
    }
    expect(
      await row.evaluate((el) => el.scrollWidth - el.clientWidth),
    ).toBeLessThanOrEqual(1);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBe(width);

    // Input history is one tap from the editing row, without the Add drawer.
    // （訳）入力履歴は、追加ドロワーを開かずに編集キー行から 1 タップで開ける。
    await page.locator('[data-web-shell-mobile-history]').tap();
    await expect(
      page.locator('[data-web-shell-composer-history-search]'),
    ).toBeVisible();
    await expect(page.locator('[data-web-shell-mobile-add-menu]')).toHaveCount(
      0,
    );
  });
}

// 【補足】「Expand editor」（全画面の拡大エディター）を開いて閉じても、下書きの内容と選択範囲が引き継がれること、
// 「Hide keyboard」でフォーカスが外れても内容が残り送信されないことを検証する。
// setSelectionRange(3, 5) は文字位置 3〜5 を選択する。絵文字を含めて UTF-16 の位置がずれないかも見ている。
test('mobile editing preserves draft, selection and keyboard dismissal @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoSession(page, scenario, daemon);
  const textarea = page.locator(COMPOSER_TEXTAREA);
  await textarea.fill('检查 😀 draft\nsecond line');
  await textarea.evaluate((element: HTMLTextAreaElement) =>
    element.setSelectionRange(3, 5),
  );
  await page.getByRole('button', { name: 'Expand editor' }).tap();
  const dialog = page.locator('[data-web-shell-expanded-editor]');
  const expanded = dialog.getByRole('textbox');
  await expect(expanded).toHaveValue('检查 😀 draft\nsecond line');
  expect(
    await expanded.evaluate((element: HTMLTextAreaElement) => [
      element.selectionStart,
      element.selectionEnd,
    ]),
  ).toEqual([3, 5]);
  await expanded.fill('edited 😀\nsecond line');
  await expanded.evaluate((element: HTMLTextAreaElement) => {
    element.setSelectionRange(2, 6);
    element.dispatchEvent(new Event('select', { bubbles: true }));
  });
  await dialog.getByRole('button', { name: 'Done', exact: true }).tap();
  await expect(dialog).toBeHidden();
  await expect(textarea).toHaveValue('edited 😀\nsecond line');
  expect(
    await textarea.evaluate((element: HTMLTextAreaElement) => [
      element.selectionStart,
      element.selectionEnd,
    ]),
  ).toEqual([2, 6]);
  await page.getByRole('button', { name: 'Hide keyboard' }).tap();
  await expect(textarea).not.toBeFocused();
  await expect(textarea).toHaveValue('edited 😀\nsecond line');
  expect(daemon.promptRequests()).toHaveLength(0);
});

// 【補足】拡大エディターのダイアログが、疑似ソフトウェアキーボードより上に収まり、中の textarea をタップで
// フォーカスできる（他の要素に覆われていない）こと、フォーカス中もダイアログと textarea がキーボードの上に
// 留まることを検証する。console.log の出力は調査用の実測値。
test('expanded editor dialog stays above the software keyboard @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await installTestSoftwareKeyboard(page);
  await gotoSession(page, scenario, daemon);
  await page.locator(COMPOSER_TEXTAREA).fill('keyboard clearance draft');
  await page.getByRole('button', { name: 'Expand editor' }).tap();
  const dialog = page.locator('[data-web-shell-expanded-editor]');
  await expect(dialog).toBeVisible();
  // Opening the dialog blurs the composer textarea, which the harness treats
  // as keyboard dismissal; raise the keyboard only once the dialog is up.
  // （訳）ダイアログを開くと入力欄の textarea からフォーカスが外れ、テスト用の仕組みはそれをキーボードを閉じたと
  // みなす。そのため、ダイアログが表示されてからキーボードを出す。
  await setTestSoftwareKeyboard(page, true);
  // The portal variable sync is rAF-debounced and the dialog animates open,
  // so poll the geometry rather than sampling once.
  // （訳）ポータル（portal: 別の DOM 位置に描画される要素）向けの CSS 変数の同期は requestAnimationFrame で
  // まとめて遅延実行され、ダイアログも開くアニメーションをするので、1 回だけ測るのではなくポーリングで待つ。
  await expect
    .poll(async () => {
      const box = await dialog.boundingBox();
      return box ? box.y + box.height : Number.POSITIVE_INFINITY;
    })
    .toBeLessThanOrEqual(TEST_KEYBOARD_TOP);
  const box = (await dialog.boundingBox())!;
  expect(box.y).toBeGreaterThanOrEqual(0);
  const expanded = dialog.getByRole('textbox');
  const textBox = (await expanded.boundingBox())!;
  const center = {
    x: textBox.x + textBox.width / 2,
    y: textBox.y + textBox.height / 2,
  };
  expect(
    await page.evaluate(({ x, y }) => {
      const hit = document.elementFromPoint(x, y);
      const target = document.querySelector(
        '[data-web-shell-expanded-editor] textarea',
      );
      return hit instanceof Node && target?.contains(hit);
    }, center),
  ).toBe(true);
  await page.touchscreen.tap(center.x, center.y);
  await expect(expanded).toBeFocused();
  // The state the fix exists for: the expanded textarea itself holds focus
  // while the keyboard is up. Measure both boxes, not just the container.
  // （訳）この修正が対象とする状態: キーボード表示中に拡大エディターの textarea 自体がフォーカスを持っている状態。
  // 外側のコンテナだけでなく、ダイアログと textarea の両方の位置を測る。
  const focusedDialogBox = (await dialog.boundingBox())!;
  const focusedTextBox = (await expanded.boundingBox())!;
  console.log(
    `[focused-keyboard-geometry] ${JSON.stringify({
      viewport: await page.evaluate(() => window.innerHeight),
      keyboardTop: TEST_KEYBOARD_TOP,
      dialog: focusedDialogBox,
      textarea: focusedTextBox,
    })}`,
  );
  expect(focusedDialogBox.y).toBeGreaterThanOrEqual(0);
  expect(focusedDialogBox.y + focusedDialogBox.height).toBeLessThanOrEqual(
    TEST_KEYBOARD_TOP,
  );
  expect(focusedTextBox.y).toBeGreaterThanOrEqual(focusedDialogBox.y);
  expect(focusedTextBox.y + focusedTextBox.height).toBeLessThanOrEqual(
    TEST_KEYBOARD_TOP,
  );
});

// 【補足】キーボードを閉じると、拡大エディターのダイアログが画面の縦中央（誤差 2px 以内）に戻り、
// キーボード表示中より高さが大きくなる（狭めていた分を元に戻す）ことを検証する。
test('expanded editor dialog re-centers when the keyboard closes @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await installTestSoftwareKeyboard(page);
  await gotoSession(page, scenario, daemon);
  await page.getByRole('button', { name: 'Expand editor' }).tap();
  const dialog = page.locator('[data-web-shell-expanded-editor]');
  await expect(dialog).toBeVisible();
  await setTestSoftwareKeyboard(page, true);
  await expect
    .poll(async () => {
      const box = await dialog.boundingBox();
      return box ? box.y + box.height : Number.POSITIVE_INFINITY;
    })
    .toBeLessThanOrEqual(TEST_KEYBOARD_TOP);
  const occludedBox = (await dialog.boundingBox())!;
  await setTestSoftwareKeyboard(page, false);
  const viewportHeight = await page.evaluate(() => window.innerHeight);
  await expect
    .poll(async () => {
      const box = await dialog.boundingBox();
      return box
        ? Math.abs(box.y + box.height / 2 - viewportHeight / 2)
        : Number.POSITIVE_INFINITY;
    })
    .toBeLessThanOrEqual(2);
  const box = (await dialog.boundingBox())!;
  expect(box.height).toBeGreaterThan(occludedBox.height);
});

// 【補足】拡大エディターでも、通常の入力欄と同じ「貼り付けの特別扱い」が効くことを検証する。
// - 長文（250 行）の貼り付けは通常、自動で添付ファイルに変換される（defaultPrevented = true）。
// - ただし全選択した状態での貼り付けは「置き換え」とみなし、添付に変換しない（例外 = exemption、defaultPrevented = false）。
// - 画像（1x1 の PNG を canvas で生成）の貼り付けは画像添付になる。
// - Done で閉じると、添付と画像が通常の入力欄に引き継がれ、元の下書きはそのまま、送信はされない。
test('expanded mobile editing retains attachment paste and selection exemptions @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoSession(page, scenario, daemon);
  await page.locator(COMPOSER_TEXTAREA).fill('keep draft');
  await page.getByRole('button', { name: 'Expand editor' }).tap();
  const expanded = page.locator('[data-web-shell-expanded-editor] textarea');
  const pasteLongText = (selected: boolean) =>
    expanded.evaluate((element: HTMLTextAreaElement, replace) => {
      element.setSelectionRange(0, replace ? element.value.length : 0);
      const clipboard = new DataTransfer();
      clipboard.setData('text/plain', 'pasted line\n'.repeat(250));
      const event = new ClipboardEvent('paste', {
        bubbles: true,
        cancelable: true,
        clipboardData: clipboard,
      });
      element.dispatchEvent(event);
      return event.defaultPrevented;
    }, selected);
  expect(await pasteLongText(true)).toBe(false);
  await expect(
    page.locator('[data-web-shell-composer-attachments]'),
  ).toHaveCount(0);
  expect(await pasteLongText(false)).toBe(true);
  await expect(
    page.locator('[data-web-shell-expanded-attachments]'),
  ).toContainText('Attached files/images: 1');
  await expanded.evaluate((element) => {
    const clipboard = new DataTransfer();
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1;
    const bytes = Uint8Array.from(
      atob(canvas.toDataURL().split(',')[1]),
      (value) => value.charCodeAt(0),
    );
    clipboard.items.add(new File([bytes], 'pasted.png', { type: 'image/png' }));
    element.dispatchEvent(
      new ClipboardEvent('paste', {
        bubbles: true,
        cancelable: true,
        clipboardData: clipboard,
      }),
    );
  });
  await expect(
    page.locator('[data-web-shell-expanded-attachments]'),
  ).toContainText('Attached files/images: 2');
  await page.getByRole('button', { name: 'Done', exact: true }).tap();
  const attachments = page.locator('[data-web-shell-composer-attachments]');
  await expect(attachments).toContainText('pasted line');
  await expect(
    page.locator('[data-web-shell-composer-images] img'),
  ).toHaveCount(1);
  await expect(page.locator(COMPOSER_TEXTAREA)).toHaveValue('keep draft');
  expect(daemon.promptRequests()).toHaveLength(0);
});

// 【補足】追加ドロワーの「All commands」からコマンド（/goal）を選ぶと、入力済みの下書きを置き換えずに先頭へ
// '/goal ' を挿入し、送信はしないことを検証する。ドロワーから入力履歴検索を開いて閉じても下書きは保持される。
test('mobile drawer inserts commands without replacing or submitting the draft @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoSession(page, scenario, daemon);
  const textarea = page.locator(COMPOSER_TEXTAREA);
  await textarea.fill('keep my instructions');
  await page.getByRole('button', { name: 'Add to message' }).tap();
  const drawer = page.locator('[data-web-shell-mobile-add-menu]');
  await expect(drawer).toBeVisible();
  await page.getByRole('button', { name: 'All commands', exact: true }).tap();
  await page.getByRole('textbox', { name: 'Search commands' }).fill('goal');
  await drawer.getByRole('button', { name: /^\/goal/ }).tap();
  await expect(drawer).toBeHidden();
  await expect(textarea).toHaveValue('/goal keep my instructions');
  expect(daemon.promptRequests()).toHaveLength(0);
  await page.getByRole('button', { name: 'Add to message' }).tap();
  await page
    .locator('[data-web-shell-mobile-add-menu]')
    .getByRole('button', { name: 'Input history', exact: true })
    .tap();
  await expect(
    page.locator('[data-web-shell-composer-history-search]'),
  ).toBeVisible();
  await page
    .locator('[data-web-shell-composer-surface]')
    .getByRole('button', { name: 'close', exact: true })
    .tap();
  await expect(textarea).toHaveValue('/goal keep my instructions');
});

// 【補足】応答の生成中（ターン実行中）に次の下書きを入力しても、停止ボタンが表示され、タップで中断要求（/cancel）が
// デーモンに送られ、下書きはそのまま残ることを検証する。
// 実行中でも送信ボタンが有効なのは、下書きを「キュー（実行中のターンの後に送る待ち行列）」に入れられるため。
test('mobile stop remains reachable with a queued draft @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoSession(page, scenario, daemon);
  const textarea = page.locator(COMPOSER_TEXTAREA);
  await textarea.fill('start a turn');
  await page.locator('[data-web-shell-composer-submit]').tap();
  await expect.poll(() => daemon.promptRequests().length).toBe(1);
  await textarea.fill('keep this follow-up');
  const stop = page.locator('[data-web-shell-composer-stop]');
  await expect(stop).toBeVisible();
  await expect(page.locator('[data-web-shell-composer-submit]')).toBeEnabled();
  await stop.tap();
  await expect
    .poll(() =>
      daemon.requests.some((request) => request.path.endsWith('/cancel')),
    )
    .toBe(true);
  await expect(textarea).toHaveValue('keep this follow-up');
});

// 412x360 is a smaller phone once the soft keyboard has resized the viewport.
// With attachments the composer fills its cap, leaving less room below the
// header than the search panel's minimum height.
//
// 日本語
// 412x360 は、ソフトウェアキーボードでビューポートが縮んだ後の小さめのスマートフォンを想定している。
// 添付があると入力欄が上限いっぱいまで広がり、ヘッダーより下に残る余白が検索パネルの最小高さより小さくなる。
// 【補足】入力履歴（localStorage の 'qwen-web-shell-history' に 8 件保存）の検索パネルを開き、
// 検索欄と閉じるボタンが他の要素に覆われずに操作できること、パネルが入力欄に重なるよう
// CSS 変数 --chat-editor-search-shift で上にずらされていること、閉じると下書きとフォーカスが戻ることを確認する。
test('mobile history search stays reachable above a soft keyboard @smoke', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 412, height: 360 });
  await page.addInitScript(() =>
    localStorage.setItem(
      'qwen-web-shell-history',
      JSON.stringify(
        Array.from({ length: 8 }, (_, index) => `saved input ${index + 1}`),
      ),
    ),
  );
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoSession(page, scenario, daemon);
  const textarea = page.locator(COMPOSER_TEXTAREA);
  await textarea.tap();
  await pasteFiles(textarea, ['first.png', 'notes-one.txt', 'notes-two.txt']);
  await textarea.fill('working draft');
  await page.getByRole('button', { name: 'Add to message' }).tap();
  await page
    .locator('[data-web-shell-mobile-add-menu]')
    .getByRole('button', { name: 'Input history', exact: true })
    .tap();
  const search = page.locator('[data-web-shell-composer-history-search]');
  await expect(search).toBeFocused();
  const close = page
    .locator('[data-web-shell-composer-surface]')
    .getByRole('button', { name: 'close', exact: true });
  // Polled: the Add drawer's closing overlay briefly covers the page.
  // （訳）ポーリングで待つ。追加ドロワーが閉じる際のオーバーレイが一瞬ページを覆うため。
  for (const control of [search, close]) {
    await expect.poll(() => isUncovered(control, { topEdge: true })).toBe(true);
  }
  // Not even the panel's minimum height fits, so it overlaps the composer.
  // （訳）パネルの最小高さすら収まらないので、パネルは入力欄に重なって表示される。
  const shift = await search.evaluate(
    (element) =>
      element
        .closest<HTMLElement>('[style*="--chat-editor-search-shift"]')
        ?.style.getPropertyValue('--chat-editor-search-shift') ?? null,
  );
  expect(shift).not.toBeNull();
  expect(Number.parseFloat(shift!)).toBeGreaterThan(0);
  await close.tap();
  await expect(textarea).toHaveValue('working draft');
  await expect(textarea).toBeFocused();
  expect(daemon.promptRequests()).toHaveLength(0);
});

// 【補足】モバイルのツールバーで、コンテキスト使用率アイコンが 44x44px のタッチ領域の中央（誤差 1px）にあること、
// モデル/モードボタンも 44px 以上、送信ボタンとの間隔が 0〜4px、追加ボタンと承認モードボタンが隙間なく並ぶことを検証する。
// 最後に 1200px 幅にしたとき、% 表示のラベルがボタンの枠内に収まることも確認する。
test('mobile context icon is centered in a compact toolbar target @smoke', async ({
  page,
}, testInfo) => {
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
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoSession(page, scenario, daemon);
  await daemon.sendEvent({
    id: 20,
    v: 1,
    type: 'session_update',
    data: {
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '' },
        _meta: { usage: { inputTokens: 1000 } },
      },
    },
  });
  const context = page.locator('[data-web-shell-context-usage]');
  await expect(context).toBeVisible();
  const button = (await context.boundingBox())!;
  const icon = (await context.locator('svg').boundingBox())!;
  expect(button.width).toBe(44);
  expect(button.height).toBe(44);
  for (const selector of [
    '[data-web-shell-model-button]',
    '[data-web-shell-mode-button]',
  ]) {
    const target = (await page.locator(selector).boundingBox())!;
    expect(target.width).toBeGreaterThanOrEqual(44);
    expect(target.height).toBeGreaterThanOrEqual(44);
  }
  expect(
    Math.abs(icon.x + icon.width / 2 - button.x - button.width / 2),
  ).toBeLessThanOrEqual(1);
  const send = (await page
    .locator('[data-web-shell-composer-submit]')
    .boundingBox())!;
  expect(send.x - button.x - button.width).toBeGreaterThanOrEqual(0);
  expect(send.x - button.x - button.width).toBeLessThanOrEqual(4);
  const add = (await page
    .getByTestId('composer-add-menu-trigger')
    .boundingBox())!;
  const approval = (await page
    .locator('[data-web-shell-mode-button]')
    .boundingBox())!;
  expect(approval.x - add.x - add.width).toBe(0);
  await page.locator('[data-web-shell-composer]').screenshot({
    path: testInfo.outputPath('mobile-toolbar-spacing.png'),
  });
  await page.setViewportSize({ width: 1200, height: 844 });
  const percentage = context.locator('span[aria-hidden="true"]');
  await expect
    .poll(() =>
      percentage.evaluate((element) => {
        const label = element.getBoundingClientRect();
        const target = element.closest('button')!.getBoundingClientRect();
        return (
          label.width > 0 &&
          label.left >= target.left &&
          label.right <= target.right
        );
      }),
    )
    .toBe(true);
});

// 【補足】入力欄内に並ぶ 7 個の編集キーが「使える」状態かを検証する共通ヘルパー。
// - 全キーが同じ行（y 座標の差 1px 以内）にあり、最小幅・高さ 34px 以上で、画面幅からはみ出さない。
// - 隣のキーと重ならない（前のキーの右端より右から始まる）。
// - visibility: hidden でないキーは、中央と上下 3.5px 外側の 3 点で elementFromPoint() がそのキー自身を返す
//   （タッチ判定がキーの見た目より少し外まで広がっていて、他の要素に奪われていない）。
async function expectInlineEditingKeysUsable(
  actions: Locator,
  editingKeys: Locator,
  viewportWidth: number,
) {
  const buttons = await editingKeys.locator('button').all();
  expect(buttons).toHaveLength(7);
  const actionsBox = (await actions.boundingBox())!;
  const minKeyWidth = minEditingKeyWidth(viewportWidth);
  const boxes = await Promise.all(
    buttons.map((button) => button.boundingBox()),
  );
  const firstKeyY = boxes[0]!.y;
  for (let index = 0; index < buttons.length; index++) {
    const box = boxes[index]!;
    expect(box).not.toBeNull();
    expect(Math.abs(box.y - firstKeyY)).toBeLessThanOrEqual(1);
    expect(box.width).toBeGreaterThanOrEqual(minKeyWidth);
    expect(box.height).toBeGreaterThanOrEqual(34);
    expect(box.x).toBeGreaterThanOrEqual(actionsBox.x - 1);
    expect(box.x + box.width).toBeLessThanOrEqual(viewportWidth);
    if (index > 0) {
      const previous = boxes[index - 1]!;
      expect(box.x).toBeGreaterThanOrEqual(previous.x + previous.width - 0.5);
    }
    const visible = await buttons[index]!.evaluate(
      (element) => getComputedStyle(element).visibility !== 'hidden',
    );
    if (!visible) continue;
    const hitCheck = await buttons[index]!.evaluate((element) => {
      const rect = element.getBoundingClientRect();
      const cx = rect.x + rect.width / 2;
      const points = [
        [cx, rect.y + rect.height / 2],
        [cx, rect.y - 3.5],
        [cx, rect.y + rect.height + 3.5],
      ] as const;
      return points.every(([x, y]) => {
        const hit = document.elementFromPoint(x, y);
        return hit !== null && (hit === element || element.contains(hit));
      });
    });
    expect(hitCheck).toBe(true);
  }
}

// 【補足】iPad（1024x768）では、ワークスペース選択ボタンと Git ブランチ表示が編集キーと同じ 1 行に並び、
// 縦中央が揃い、折り返さず、ページが横にはみ出さないことを検証する。
// ワークスペース名をわざと長くして、省略表示がレイアウトを崩さないかも見ている。
// `!` は非 null アサーション（workspaces が必ず存在するとコンパイラに伝える）。
test('iPad touch composer shares the single editing row with workspace and git without wrapping @smoke', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  const scenario = createGitWorkspaceScenario();
  scenario.capabilities.workspaces![0]!.cwd = `/tmp/${'long-workspace-name-'.repeat(4)}`;
  scenario.capabilities.workspaces!.push({
    id: 'secondary',
    cwd: '/tmp/another-project',
    primary: false,
    trusted: true,
  });
  await installScenario(page, scenario, testInfo);
  await page.goto('/');
  const actions = page.locator('[data-web-shell-mobile-editing-actions]');
  const workspace = actions.getByRole('button', {
    name: 'Workspace',
    exact: true,
  });
  const branch = actions.locator('[data-web-shell-git-branch]');
  const caretUp = actions.locator('[data-web-shell-mobile-caret-up]');
  const expand = actions.getByRole('button', {
    name: 'Expand editor',
    exact: true,
  });
  await expect(workspace).toBeVisible({ timeout: 10_000 });
  await expect(branch).toBeVisible();
  const chevron = branch.locator(':scope > svg');
  await expect(chevron).toHaveCSS('width', '9px');
  await expect(chevron).toHaveCSS('height', '9px');
  await expect(expand.locator('svg')).toHaveCSS('width', '18px');
  const workspaceBox = (await workspace.boundingBox())!;
  const branchBox = (await branch.boundingBox())!;
  const caretUpBox = (await caretUp.boundingBox())!;
  const expandBox = (await expand.boundingBox())!;
  const workspaceCenterY = workspaceBox.y + workspaceBox.height / 2;
  const branchCenterY = branchBox.y + branchBox.height / 2;
  const expandCenterY = expandBox.y + expandBox.height / 2;
  expect(Math.abs(workspaceCenterY - expandCenterY)).toBeLessThanOrEqual(1);
  expect(Math.abs(branchCenterY - expandCenterY)).toBeLessThanOrEqual(1);
  expect(branchBox.x + branchBox.width).toBeLessThanOrEqual(caretUpBox.x);
  await expectInlineEditingKeysUsable(
    actions,
    actions.locator('[data-web-shell-mobile-editing-keys]'),
    1024,
  );
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(
    1024,
  );
});

// 【補足】ブランチ選択ポップオーバーで「New Branch…」に入力途中のブランチ名が、画面幅の変化
// （528px ⇔ 390px でポップオーバーの配置が変わる）でも消えないことを検証する。
// 一方、Escape で明示的に閉じて開き直した場合は、フォームの下書きはリセットされる。
test('ordinary branch picker preserves an unconfirmed New Branch draft across mobile placement changes @smoke', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const workspaceCwd = `/tmp/${'long-workspace-name-'.repeat(4)}`;
  const scenario = createGitWorkspaceScenario({
    gitStatus: { v: 2, workspaceCwd, branch: 'main' },
  });
  scenario.capabilities.workspaces![0]!.cwd = workspaceCwd;
  // An untrusted primary workspace disables GitModePopover and falls back to
  // the ordinary BranchPickerPopover on the composer chip.
  // （訳）プライマリワークスペースを未信頼（untrusted）にすると GitModePopover が無効になり、
  // 入力欄のチップは通常の BranchPickerPopover にフォールバックする。
  scenario.capabilities.workspaces![0]!.trusted = false;
  await installScenario(page, scenario, testInfo);
  await page.goto('/');
  const branchChip = page.locator('[data-web-shell-git-branch]');
  await expect(branchChip).toBeVisible({ timeout: 10_000 });
  await branchChip.tap();
  const newBranchAction = page.getByRole('button', { name: 'New Branch…' });
  await expect(newBranchAction).toBeVisible({ timeout: 10_000 });
  await newBranchAction.tap();
  const newBranchInput = page.getByPlaceholder('Branch name');
  await expect(newBranchInput).toBeVisible();
  await newBranchInput.fill('feature/preserved-across-tier');

  for (const width of [528, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await expect(newBranchInput).toBeVisible();
    await expect(newBranchInput).toHaveValue('feature/preserved-across-tier');
  }

  // Explicitly closing and reopening the popover resets the form draft.
  // （訳）ポップオーバーを明示的に閉じて開き直すと、フォームの下書きはリセットされる。
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await expect(newBranchInput).toHaveCount(0);
  await branchChip.tap();
  await expect(page.getByRole('button', { name: 'New Branch…' })).toBeVisible();
  await expect(newBranchInput).toHaveCount(0);
});

// 【補足】6 種類の画面幅で、ワークスペース選択と編集キーのレイアウトを検証する。
// 1. ワークスペースボタンと Git ブランチ表示のタッチ領域が 44px 以上。長いワークスペース名は省略表示される。
// 2. 1 回目のタップでワークスペースメニューが開き（ボタン位置は動かない）、2 件目を選ぶと表示名が変わる。
// 3. 480px 以上（iPad の分割表示相当）: ワークスペースと Git は編集キー行に並ぶ。
//    480px 未満（スマートフォン、「案 3A」）: 入力欄の下の行（context row）に表示し、入力欄にフォーカスすると隠す。
//    320px 以下ではラベルを隠してアイコンだけにする。
// 4. フォーカスしても編集キー行の高さが変わらず（ガタつかない）、7 個のキーが使える状態。
// 5. フォーカスを外すと「Hide keyboard」は visibility: hidden になる（場所は確保したまま隠す）。ページ幅のはみ出し無し。
for (const width of [240, 310, 320, 345, 390, 480]) {
  test(`mobile workspace opens on the first tap and keeps editing controls on one row at ${width}px @smoke`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width, height: 844 });
    const workspaceCwd = `/tmp/${'long-workspace-name-'.repeat(6)}`;
    const scenario = createGitWorkspaceScenario({
      gitStatus: { v: 2, workspaceCwd, branch: 'main' },
    });
    scenario.capabilities.workspaces![0]!.cwd = workspaceCwd;
    scenario.capabilities.workspaces!.push({
      id: 'secondary',
      cwd: '/tmp/another-project',
      primary: false,
      trusted: true,
    });
    await installScenario(page, scenario, testInfo);
    await page.goto('/');
    const textarea = page.locator(COMPOSER_TEXTAREA);
    const composer = page.locator('[data-web-shell-composer]');
    const actions = composer.locator('[data-web-shell-mobile-editing-actions]');
    const editingKeys = composer.locator(
      '[data-web-shell-mobile-editing-keys]',
    );
    const workspace = composer.locator('button[aria-label="Workspace"]');
    const keyboard = composer.getByRole('button', {
      name: 'Hide keyboard',
      exact: true,
    });

    await expect(workspace).toBeVisible({ timeout: 10_000 });
    const idleEditingHeight = (await editingKeys.boundingBox())!.height;

    const workspaceBeforeTap = (await workspace.boundingBox())!;
    expect(workspaceBeforeTap.height).toBeGreaterThanOrEqual(44);
    expect(workspaceBeforeTap.width).toBeGreaterThanOrEqual(44);
    const gitHeight = await composer
      .locator('[data-web-shell-git-branch]')
      .evaluate((element) => element.getBoundingClientRect().height);
    const gitWidth = await composer
      .locator('[data-web-shell-git-branch]')
      .evaluate((element) => element.getBoundingClientRect().width);
    expect(gitHeight).toBeGreaterThanOrEqual(44);
    expect(gitWidth).toBeGreaterThanOrEqual(44);
    const value = workspace.locator('[data-slot="select-value"]');
    const initialWorkspaceLabel = await value.innerText();
    if (await value.isVisible()) {
      expect(
        await value.evaluate(
          (element) => element.scrollWidth > element.clientWidth,
        ),
      ).toBe(true);
    }
    await expect(workspace).toHaveAttribute('aria-expanded', 'false');
    await workspace.tap();
    await expect(workspace).toHaveAttribute('aria-expanded', 'true');
    const workspaceMenu = page.getByRole('menu');
    const workspaceOptions = page.getByRole('menuitemradio');
    await expect(workspaceMenu).toBeVisible();
    const workspaceAfterTap = (await workspace.boundingBox())!;
    expect(workspaceAfterTap.y).toBeCloseTo(workspaceBeforeTap.y, 0);
    await expect(workspaceOptions).toHaveCount(2);
    await expect(workspaceOptions.first()).toBeVisible();
    await expect.poll(() => isUncovered(workspaceOptions.first())).toBe(true);
    await workspaceOptions.nth(1).tap();
    await expect(workspaceMenu).toHaveCount(0);
    await expect(value).toHaveText('another-project');
    await expect(value).not.toHaveText(initialWorkspaceLabel);

    const branchLabel = composer.locator('[data-web-shell-git-branch-label]');
    if (width >= 480) {
      // Medium iPad split: workspace and compact git share the single editing row.
      // （訳）中くらいの iPad 分割表示: ワークスペースとコンパクトな Git 表示が 1 つの編集行を共有する。
      await expect(
        actions.locator('button[aria-label="Workspace"]'),
      ).toHaveCount(1);
      await expect(
        actions.locator('[data-web-shell-git-branch]'),
      ).toBeVisible();
      await expect(
        composer.locator('[data-web-shell-composer-context-row]'),
      ).toHaveCount(0);
    } else {
      // Narrow phone (scheme 3A): workspace and git live in the single-row strip
      // below the composer while blurred, and hide on focus.
      // （訳）幅の狭いスマートフォン（案 3A）: フォーカスが無い間、ワークスペースと Git は入力欄の下にある 1 行の帯に置かれ、
      // フォーカスすると隠れる。
      const belowRow = composer.locator(
        '[data-web-shell-composer-context-row]',
      );
      await expect(belowRow).toHaveCount(1);
      await expect(
        actions.locator('button[aria-label="Workspace"]'),
      ).toHaveCount(0);
      const composerWidth = await composer.evaluate(
        (element) =>
          element
            .querySelector('[data-web-shell-composer-surface]')!
            .getBoundingClientRect().width,
      );
      if (width <= 320 || composerWidth <= 320) {
        await expect(value).toBeHidden();
        await expect(branchLabel).toBeHidden();
      } else {
        await expect(branchLabel).toBeVisible();
      }
      await expect(workspace).toBeVisible();
      await expect(
        belowRow.locator('[data-web-shell-git-branch]'),
      ).toBeVisible();
    }

    await textarea.tap();
    await expect(keyboard).toBeVisible();
    const focusedEditingHeight = (await editingKeys.boundingBox())!.height;
    expect(
      Math.abs(focusedEditingHeight - idleEditingHeight),
    ).toBeLessThanOrEqual(1);

    await expectInlineEditingKeysUsable(actions, editingKeys, width);

    if (width >= 480) {
      const workspaceBox = (await workspace.boundingBox())!;
      const caretUpBox = (await editingKeys
        .locator('[data-web-shell-mobile-caret-up]')
        .boundingBox())!;
      const workspaceCenterY = workspaceBox.y + workspaceBox.height / 2;
      const caretCenterY = caretUpBox.y + caretUpBox.height / 2;
      expect(Math.abs(workspaceCenterY - caretCenterY)).toBeLessThanOrEqual(1);
      expect(workspaceBox.x + workspaceBox.width).toBeLessThanOrEqual(
        caretUpBox.x,
      );
    } else {
      await expect(
        composer.locator('[data-web-shell-composer-context-row]'),
      ).toHaveCount(0);
    }

    await textarea.evaluate((element) => element.blur());
    await expect(keyboard).toBeHidden();
    await expect(
      composer.locator('button[aria-label="Hide keyboard"]'),
    ).toHaveCSS('visibility', 'hidden');

    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBe(width);
    await composer.screenshot({
      path: testInfo.outputPath(`mobile-composer-${width}.png`),
    });
  });
}

// 【補足】幅 320px のコンパクトな Git モードチップでも、競合（conflict）ファイルがあることを示す赤い印
// （data-tone="error"、7px 以上）が隠れずに表示され、aria-label にも競合数が含まれ、タップでメニューが開くことを検証する。
test('mobile compact branch keeps a visible conflict indicator and usable menu @smoke', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 320, height: 844 });
  const scenario = createGitWorkspaceScenario({
    gitStatus: {
      v: 2,
      workspaceCwd: '/tmp/qwen-web-shell-e2e',
      branch: 'main',
      conflicted: 1,
    },
  });
  scenario.capabilities.workspaces!.push({
    id: 'secondary',
    cwd: '/tmp/another-project',
    primary: false,
    trusted: true,
  });
  await installScenario(page, scenario, testInfo);
  await page.goto('/');
  const branch = page.getByTestId('git-mode-chip');
  await expect(branch).toBeVisible({ timeout: 10_000 });
  await expect(branch).toHaveAttribute(
    'aria-label',
    'Git mode: main — 1 conflicted',
  );
  const indicator = branch.locator('[data-tone="error"]');
  await expect(indicator).toHaveCount(1);
  await expect(indicator).toBeVisible();
  const indicatorBounds = (await indicator.boundingBox())!;
  expect(indicatorBounds.width).toBeGreaterThanOrEqual(7);
  expect(indicatorBounds.height).toBeGreaterThanOrEqual(7);
  expect(
    await indicator.evaluate((element) => getComputedStyle(element).display),
  ).not.toBe('none');
  await page.screenshot({
    path: testInfo.outputPath('branch-conflict-320.png'),
  });
  await branch.tap();
  await expect(branch).toHaveAttribute('aria-expanded', 'true');
  await expect(page.getByRole('radio', { name: /Worktree/ })).toBeVisible();
});

// 412x450 is a Pixel 7 once the soft keyboard has resized the viewport. Under
// scheme 3A, workspace and branch sit on a single row below the composer while
// blurred and hide once the textarea focuses so attachments stay reachable.
//
// 日本語
// 412x450 は、ソフトウェアキーボードでビューポートが縮んだ後の Pixel 7 を想定している。案 3A では、
// フォーカスが無い間はワークスペースとブランチが入力欄の下の 1 行に並び、textarea にフォーカスすると隠れて、
// 添付ファイルに手が届くようにする。
// 【補足】添付を 3 件貼り付けた後、最後の添付の「削除」ボタンが（スクロールすれば）覆われずに押せることを確認する。
test('mobile attachments stay reachable above a soft keyboard @smoke', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 412, height: 450 });
  const scenario = createGitWorkspaceScenario({
    gitStatus: {
      v: 2,
      workspaceCwd: '/tmp/qwen-web-shell-e2e',
      branch: `feature/${'a'.repeat(60)}`,
    },
  });
  scenario.capabilities.workspaces!.push({
    id: 'secondary',
    cwd: '/tmp/another-project',
    trusted: true,
    primary: false,
  });
  await installScenario(page, scenario, testInfo);
  await page.goto('/');
  const belowRow = page.locator('[data-web-shell-composer-context-row]');
  const branch = belowRow.locator('[data-web-shell-git-branch]');
  const workspace = belowRow.getByRole('button', {
    name: 'Workspace',
    exact: true,
  });
  await expect(branch).toBeVisible({ timeout: 10_000 });
  expect(
    Math.abs(
      (await branch.boundingBox())!.y - (await workspace.boundingBox())!.y,
    ),
  ).toBeLessThanOrEqual(1);
  const textarea = page.locator(COMPOSER_TEXTAREA);
  await textarea.tap();
  await expect(belowRow).toHaveCount(0);
  await pasteFiles(textarea, ['first.png', 'notes-one.txt', 'notes-two.txt']);
  const remove = page.getByRole('button', { name: 'Remove notes-two.txt' });
  await expect(remove).toBeAttached();
  // The strip caps its own height, so the trailing card is scrolled to first.
  // （訳）添付の帯は自身の高さに上限があるので、末尾のカードまで先にスクロールしてから確認する。
  const strip = page.locator('[data-web-shell-composer-attachments]');
  await expect
    .poll(async () => {
      await strip.evaluate((element) => {
        element.scrollTop = element.scrollHeight;
      });
      return isUncovered(remove);
    })
    .toBe(true);
});

// 480x360 keeps the medium inline context row mounted while staying below the
// height at which the strip stays readable (see the design doc), so the strip
// is a sliver either way; what the height-cap rule must hold even there is
// that showing the workspace row never shrinks it.
//
// 日本語
// 480x360 では、中サイズ向けのインラインのコンテキスト行（ワークスペース/Git の行）が表示されたままで、
// しかも添付の帯が読みやすさを保てる高さ（設計ドキュメント参照）を下回る。つまりどちらにしても帯は細い隙間程度
// になるが、それでも高さ上限のルールが守るべきなのは「ワークスペース行を表示しても帯が縮まない」ことである。
// 【補足】Git ワークスペースあり（行あり）と無し（行なし）の 2 ページで帯の高さを測り、「行あり ≧ 行なし」を確認する。
// 2 つ目のページは同じブラウザコンテキストで newPage() し、finally で必ず閉じる。
test('mobile workspace row does not shrink the attachments strip @smoke', async ({
  page,
}, testInfo) => {
  const stripHeight = async (
    target: Page,
    scenario: WebShellDaemonScenario,
    withRow: boolean,
  ): Promise<{
    height: number;
    inlineContextCount: number;
    inlineContextHeight: string;
  }> => {
    await target.setViewportSize({ width: 480, height: 360 });
    await installScenario(target, scenario, testInfo);
    await target.goto('/');
    const textarea = target.locator(COMPOSER_TEXTAREA);
    await expect(textarea).toBeVisible();
    if (withRow) {
      await expect(target.locator('[data-web-shell-git-branch]')).toBeVisible({
        timeout: 10_000,
      });
    }
    await textarea.tap();
    await pasteFiles(textarea, ['first.png', 'notes-one.txt', 'notes-two.txt']);
    const strip = target.locator('[data-web-shell-composer-attachments]');
    // Attached, not visible: when the cap rule is broken the strip collapses
    // to 0px, and the comparison below — not the wait — should be what fails.
    // （訳）visible ではなく attached（DOM に存在する）で待つ。上限ルールが壊れると帯は 0px に潰れるが、
    // そのとき失敗すべきなのは待機ではなく下の比較のほうだから。
    await expect(strip).toBeAttached();
    return {
      height: await strip.evaluate(
        (element) => element.getBoundingClientRect().height,
      ),
      inlineContextCount: await target
        .locator('[data-web-shell-mobile-editing-actions]')
        .locator('[class*="mobileContextRow"]')
        .count(),
      inlineContextHeight: await target.evaluate(() =>
        getComputedStyle(
          document.querySelector('[data-web-shell-mobile-editing-actions]')!,
        ).getPropertyValue('--chat-editor-context-row-height'),
      ),
    };
  };
  const withRow = await stripHeight(page, createGitWorkspaceScenario(), true);
  const secondPage = await page.context().newPage();
  try {
    const withoutRow = await stripHeight(
      secondPage,
      createWebShellDaemonScenario(),
      false,
    );
    expect(withRow.inlineContextCount).toBe(1);
    expect(withRow.inlineContextHeight).toBe('44px');
    expect(withoutRow.inlineContextCount).toBe(0);
    expect(withoutRow.inlineContextHeight).toBe('');
    expect(withRow.height).toBeGreaterThanOrEqual(withoutRow.height);
  } finally {
    await secondPage.close();
  }
});

// Pastes each file as its own clipboard event, like a phone keyboard does.
// （訳）スマートフォンのキーボードと同じように、ファイルを 1 つずつ別々のクリップボードイベントとして貼り付ける。
// 【補足】.png は canvas で生成した 120x90 の画像、それ以外は小さなテキストファイルとして貼る。間に 100ms 待つ。
async function pasteFiles(textarea: Locator, names: string[]): Promise<void> {
  await textarea.evaluate(async (element, fileNames) => {
    const canvas = document.createElement('canvas');
    canvas.width = 120;
    canvas.height = 90;
    const png = await new Promise<Blob>((resolve) =>
      canvas.toBlob((blob) => resolve(blob!), 'image/png'),
    );
    for (const name of fileNames) {
      const data = new DataTransfer();
      data.items.add(
        name.endsWith('.png')
          ? new File([png], name, { type: 'image/png' })
          : new File(['notes\n'], name, { type: 'text/plain' }),
      );
      element.dispatchEvent(
        new ClipboardEvent('paste', {
          clipboardData: data,
          bubbles: true,
          cancelable: true,
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }, names);
}

// True when the control is topmost at its centre and, with `topEdge`, also
// just inside its top edge, so a control half under the header cannot pass.
// （訳）コントロールが中心点で最前面にあれば true。`topEdge` を指定すると上端のすぐ内側でも確認するので、
// 半分がヘッダーの下に隠れているコントロールは合格しない。
function isUncovered(
  control: Locator,
  { topEdge = false } = {},
): Promise<boolean> {
  return control.evaluate((element, checkTopEdge) => {
    const rect = element.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const ys = [rect.top + rect.height / 2];
    if (checkTopEdge) ys.push(rect.top + 1);
    return ys.every((y) => {
      const hit = document.elementFromPoint(x, y);
      return element === hit || element.contains(hit);
    });
  }, topEdge);
}

// 【補足】以下はこのファイル共通のヘルパー。
// installScenario: Playwright の baseURL を渡してモックデーモンを登録する（page.goto より前に呼ぶ）。
async function installScenario(
  page: Page,
  scenario: WebShellDaemonScenario,
  testInfo: TestInfo,
): Promise<MockDaemonController> {
  return installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
}

// 【補足】gotoSession: セッション画面を開き、起動待ち画面（ゲート）ではない本体が出るのを待ってから履歴再生を完了させる。
async function gotoSession(
  page: Page,
  scenario: WebShellDaemonScenario,
  daemon: MockDaemonController,
): Promise<void> {
  await page.goto(`/session/${encodeURIComponent(scenario.sessionId)}`);
  await expect(
    page.locator('[data-web-shell-root]:not([data-web-shell-gate])'),
  ).toBeVisible();
  await completeReplay(page, daemon, scenario.sessionId);
}

// 【補足】completeReplay: アプリが SSE 接続を張るのを待ち、履歴再生完了（replay complete）イベントを送って
// "Loading..." 表示が消える（＝入力可能になる）まで待つ。
async function completeReplay(
  page: Page,
  daemon: MockDaemonController,
  sessionId?: string,
  replayedCount = 0,
): Promise<void> {
  const connection = await daemon.sse.waitForConnection(sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId: connection.sessionId,
      replayedCount,
    }),
  );
  await expect(page.getByText('Loading...')).toHaveCount(0);
}

// 【補足】firstRequestBody: 記録されたデーモンへの要求のうち最初の 1 件の本文（JSON オブジェクト）を返す。
function firstRequestBody(
  requests: readonly DaemonRequestRecord[],
): Record<string, unknown> {
  const request = requests[0];
  if (!request) throw new Error('Expected a recorded daemon request.');
  expect(typeof request.body).toBe('object');
  expect(request.body).not.toBeNull();
  return request.body as Record<string, unknown>;
}

// 【補足】expectPromptBodyToContainText: プロンプト送信の本文 { prompt: [...] } の中に、
// { type: 'text', text } と完全一致するブロックがあることを検証する。
// unknown 型の値を typeof や null チェックで絞り込みながらアクセスしている（any を使わない書き方）。
function expectPromptBodyToContainText(
  body: Record<string, unknown>,
  text: string,
): void {
  const prompt = body['prompt'];
  expect(Array.isArray(prompt)).toBe(true);
  const blocks = prompt as readonly unknown[];
  expect(
    blocks.some(
      (block) =>
        typeof block === 'object' &&
        block !== null &&
        (block as Record<string, unknown>)['type'] === 'text' &&
        (block as Record<string, unknown>)['text'] === text,
    ),
  ).toBe(true);
}

// 【補足】入力履歴検索の基本動作（幅 240px）:
// - 検索欄にフォーカスが入り、高さ 44px 以上・文字 16px（iOS の自動ズーム防止）。
// - 'older' で絞り込んで結果をタップすると、入力欄がその内容に置き換わりフォーカスが戻る。
// - 何も選ばずに閉じた場合は、元の下書きとフォーカスがそのまま戻る。どちらでも送信はされない。
test('mobile history search restores results and draft focus @smoke', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 240, height: 700 });
  await page.addInitScript(() =>
    localStorage.setItem(
      'qwen-web-shell-history',
      JSON.stringify(['older saved input', 'newer saved input']),
    ),
  );
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoSession(page, scenario, daemon);
  const textarea = page.locator(COMPOSER_TEXTAREA);
  await textarea.fill('working draft');
  const open = async () => {
    await page.getByRole('button', { name: 'Add to message' }).tap();
    await page
      .locator('[data-web-shell-mobile-add-menu]')
      .getByRole('button', { name: 'Input history', exact: true })
      .tap();
  };
  await open();
  const search = page.locator('[data-web-shell-composer-history-search]');
  await expect(search).toBeFocused();
  expect((await search.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await expect(search).toHaveCSS('font-size', '16px');
  await search.fill('older');
  await page.getByRole('button', { name: /older saved input/ }).tap();
  await expect(textarea).toHaveValue('older saved input');
  await expect(textarea).toBeFocused();
  await textarea.fill('another draft');
  await open();
  await page
    .locator('[data-web-shell-composer-surface]')
    .getByRole('button', { name: 'close', exact: true })
    .tap();
  await expect(textarea).toHaveValue('another draft');
  await expect(textarea).toBeFocused();
  expect(daemon.promptRequests()).toHaveLength(0);
});

// 【補足】追加ドロワーから「Shell mode」に入るとドロワーが閉じ、入力欄にフォーカスが戻り、下書きが残ることを検証する。
// シェルモード中は、編集キー行には「Exit Shell」を出さず、ドロワー側にだけ出す。
// またシェルモードではチャット用の「All commands」や「Skills」項目はドロワーから消える。
test('mobile Shell entry closes the drawer and returns editor focus @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoSession(page, scenario, daemon);
  const textarea = page.locator(COMPOSER_TEXTAREA);
  await textarea.fill('keep draft');
  await page.getByRole('button', { name: 'Add to message', exact: true }).tap();
  await page.getByRole('button', { name: 'Shell mode', exact: true }).tap();
  await expect(textarea).toBeFocused();
  await expect(textarea).toHaveValue('keep draft');
  await expect(
    page
      .locator('[data-web-shell-mobile-editing-actions]')
      .getByRole('button', { name: 'Exit Shell', exact: true }),
  ).toHaveCount(0);
  await page.getByRole('button', { name: 'Add to message', exact: true }).tap();
  const drawer = page.locator('[data-web-shell-mobile-add-menu]');
  await expect(
    drawer.getByRole('button', { name: 'All commands', exact: true }),
  ).toHaveCount(0);
  await expect(
    drawer.getByRole('button', { name: 'Skills', exact: true }),
  ).toHaveCount(0);
  await drawer.getByRole('button', { name: 'Exit Shell', exact: true }).tap();
  await expect(textarea).toBeFocused();
  await expect(textarea).toHaveValue('keep draft');
  expect(daemon.promptRequests()).toHaveLength(0);
});

for (const width of [240, 360]) {
  // 【補足】シェルモードでも編集キー 7 個が 1 行に収まり、各キーが最小幅・高さ 36px で、
  // 上下 3.5px 外側のタッチも自身が受け取る（隣接要素に奪われない）ことを、幅 240px / 360px で検証する。
  test(`mobile Shell mode keeps every editing key on one visible row at ${width}px @smoke`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width, height: 844 });
    const scenario = createWebShellDaemonScenario();
    const daemon = await installScenario(page, scenario, testInfo);
    await gotoSession(page, scenario, daemon);
    const textarea = page.locator(COMPOSER_TEXTAREA);
    await textarea.fill('!pwd');
    await page
      .getByRole('button', { name: 'Add to message', exact: true })
      .tap();
    await page.getByRole('button', { name: 'Shell mode', exact: true }).tap();
    const actions = page.locator('[data-web-shell-mobile-editing-actions]');
    await expect(page.locator('[data-web-shell-mobile-add-menu]')).toHaveCount(
      0,
    );
    await expect(
      actions.getByRole('button', { name: 'Exit Shell', exact: true }),
    ).toHaveCount(0);

    const buttons = actions.getByRole('button');
    await expect(buttons).toHaveCount(7);
    const actionBox = (await actions.boundingBox())!;
    for (const button of await buttons.all()) {
      const box = (await button.boundingBox())!;
      expect(box.width).toBeGreaterThanOrEqual(minEditingKeyWidth(width));
      expect(box.height).toBe(36);
      expect(Math.abs(box.y - actionBox.y)).toBeLessThanOrEqual(5);
      expect(box.x).toBeGreaterThanOrEqual(actionBox.x - 1);
      expect(box.x + box.width).toBeLessThanOrEqual(
        actionBox.x + actionBox.width + 1,
      );
      const hitAreas = await button.evaluate((element) => {
        const rect = element.getBoundingClientRect();
        const x = rect.x + rect.width / 2;
        return [rect.y - 3.5, rect.y + rect.height + 3.5].every((y) => {
          const hit = document.elementFromPoint(x, y);
          return hit === element || element.contains(hit);
        });
      });
      expect(hitAreas).toBe(true);
    }
    expect(
      await actions.evaluate((el) => el.scrollWidth - el.clientWidth <= 1),
    ).toBe(true);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBe(width);

    // The shell exit stays available in the Add drawer, outside the 7-key row.
    // （訳）シェルモードの終了は、7 個のキーの行ではなく追加ドロワーの中から引き続き行える。
    await page
      .getByRole('button', { name: 'Add to message', exact: true })
      .tap();
    const drawer = page.getByRole('dialog', { name: 'Add to message' });
    await drawer.getByRole('button', { name: 'Exit Shell', exact: true }).tap();
    await expect(textarea).toBeFocused();
    await expect(textarea).toHaveValue('!pwd');

    // The trailing Expand editor action is directly tappable without scrolling
    // the editing row horizontally on a 240px viewport.
    // （訳）末尾の「Expand editor」は、240px のビューポートでも編集行を横スクロールせずに直接タップできる。
    await actions
      .getByRole('button', { name: 'Expand editor', exact: true })
      .tap();
    await expect(
      page.locator('[data-web-shell-expanded-editor]'),
    ).toBeVisible();
    await page.screenshot({
      path: testInfo.outputPath(`shell-expanded-${width}.png`),
    });
  });
}
