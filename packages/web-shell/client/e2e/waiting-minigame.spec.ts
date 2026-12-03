// 【補足】このファイルの役割: エージェントの応答待ち中に表示される「待ち時間カード」
// （components/WaitingMinigame.tsx）の E2E テスト（Playwright）。
// 待ち時間カードには Q&A のアクティビティ・ヒートマップ（GitHub の草のようなカレンダー）と、
// 設定で有効化したときだけ現れるミニゲーム（テトリス / スネーク）がある。
// - ゲームの有効化は localStorage の 'qwen-code-web-shell-waiting-games'（utils/waitingGamesConfig.ts）。
// - 本物のデーモンの代わりに ./utils/mockDaemon.ts のモックを使い、SSE イベントを手動で送って
//   「ターン実行中」「ターン完了」の状態を作り出す。
// - page.screenshot は目視確認用の画像を testInfo.outputPath() に保存するだけで、画像比較はしない。
import { expect, test, type Page, type TestInfo } from '@playwright/test';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  turnCompleteEvent,
  type MockDaemonController,
  type WebShellDaemonScenario,
} from './utils/mockDaemon';

// 【補足】モックデーモンをページに組み込む。baseURL は playwright.config.ts のプロジェクト設定から取る。
async function installScenario(
  page: Page,
  scenario: WebShellDaemonScenario,
  testInfo: TestInfo,
): Promise<MockDaemonController> {
  return installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
}

// 【補足】セッション画面を開き、アプリ本体（ゲート画面でない data-web-shell-root）の表示 →
// SSE 接続の確立 → 履歴再生完了イベント（replay complete）の送信 → 「Loading...」消失、
// までを待つ。これでユーザー操作可能な状態になる。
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

// 【補足】プロンプトを送信してターンを開始し、アシスタントの途中応答を流して「応答待ち」状態にした上で、
// 待ち時間カードのトリガーボタンを押してカードを開く共通手順。
// expect.poll は値が期待どおりになるまで関数を繰り返し評価して待つ（送信リクエストが届くまで待機）。
async function startWaitingCard(
  page: Page,
  daemon: MockDaemonController,
  prompt: string,
): Promise<void> {
  const editor = page.locator('[data-web-shell-composer-editor] .cm-content');
  await editor.click();
  await page.keyboard.type(prompt);
  await page.locator('[data-web-shell-composer-submit]').click();
  await expect.poll(() => daemon.promptRequests().length).toBe(1);
  await daemon.sendEvent(assistantTextEvent('Working on it', { id: 10 }));
  await expect(page.locator('[data-web-shell-message-list]')).toContainText(
    'Working on it',
  );
  const trigger = page.locator('[data-component="waiting-minigame-trigger"]');
  await expect(trigger).toBeVisible({ timeout: 10_000 });
  await trigger.click();
  const game = page.locator('[data-component="waiting-minigame"]');
  await expect(game).toBeVisible();
}

// 【補足】ブラウザ内の Math.random を固定値を返す関数に差し替える。
// WaitingMinigame.tsx はゲーム選択に `Math.random() < 0.5 ? 'tetris' : 'snake'` を使うため、
// 0.1 ならテトリス、0.9 ならスネークを確定的に選ばせられる（テストを再現可能にするため）。
// page.evaluate の関数はブラウザ側で実行され、第 2 引数がシリアライズされて渡される。
async function forceRandom(page: Page, value: number): Promise<void> {
  await page.evaluate((forced) => {
    Math.random = () => forced;
  }, value);
}

// 【補足】ゲーム開始時の「Qwen Code」ロゴのイントロ演出（role=img）が消える＝本編のゲーム盤面に
// 切り替わったことを待つ。ReturnType<Page['locator']> は「page.locator() の戻り値の型」（Locator）を表す型演算。
async function waitForGame(game: ReturnType<Page['locator']>): Promise<void> {
  await expect(
    game.locator('[role="img"][aria-label="Qwen Code"]'),
  ).toHaveCount(0);
}

test('shows the activity heatmap, moves the intro into Tetris and closes when the turn ends @smoke', async ({
  page,
}, testInfo) => {
  // 【補足】一連の流れを通しで検証するスモークテスト（@smoke タグで抽出実行できる）:
  // 1. ターン実行中にトリガーが出る → 2. カードを開くとヒートマップ（44 週 x 7 日）とツールチップ
  // → 3. 数秒後にゲーム開始ボタン → 4. イントロ演出（data-settling → data-landed）を経てテトリス盤面
  // → 5. Space で一時停止/再開 → 6. Escape でカードを閉じる → 7. ターン完了でトリガー自体が消える。
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  // 【補足】addInitScript はページ読み込み前に毎回実行されるスクリプト。アプリ起動前に
  // localStorage でゲームを有効化しておく。
  await page.addInitScript(() => {
    window.localStorage.setItem('qwen-code-web-shell-waiting-games', '1');
  });
  await gotoSession(page, scenario, daemon);

  const editor = page.locator('[data-web-shell-composer-editor] .cm-content');
  await editor.click();
  await page.keyboard.type('Ping while waiting');
  await page.locator('[data-web-shell-composer-submit]').click();
  await expect.poll(() => daemon.promptRequests().length).toBe(1);

  await daemon.sendEvent(assistantTextEvent('Working on it', { id: 10 }));
  await expect(page.locator('[data-web-shell-message-list]')).toContainText(
    'Working on it',
  );

  const trigger = page.locator('[data-component="waiting-minigame-trigger"]');
  await expect(trigger).toBeVisible({ timeout: 10_000 });
  await expect(trigger).toHaveAttribute('aria-expanded', 'false');
  await page.screenshot({
    path: testInfo.outputPath('waiting-minigame-trigger.png'),
  });

  await trigger.click();
  const game = page.locator('[data-component="waiting-minigame"]');
  await expect(game).toBeVisible();
  await expect(game).toContainText('Q&A activity');
  await expect(game).toContainText('Activity');
  await expect(game.locator('[data-level]')).toHaveCount(44 * 7);
  await expect(trigger).toHaveAttribute('aria-expanded', 'true');

  await game.locator('[data-level]:not([data-empty="true"])').first().hover();
  const tooltip = game.locator('[role="tooltip"]');
  await expect(tooltip).toBeVisible();
  await expect(tooltip).toContainText('Q&A');
  await expect(tooltip).toContainText('Click to locate');
  await page.screenshot({
    path: testInfo.outputPath('waiting-minigame-heatmap-tooltip.png'),
  });

  // 【補足】ゲーム開始ボタンは最初は存在せず（toHaveCount(0)）、一定時間後に現れることを確認する。
  const start = game.locator('[data-component="waiting-minigame-start"]');
  await expect(start).toHaveCount(0);
  await expect(start).toBeVisible({ timeout: 8_000 });
  await page.waitForTimeout(250);
  await page.screenshot({
    path: testInfo.outputPath('waiting-minigame-heatmap.png'),
  });

  await forceRandom(page, 0.1);
  await start.click();
  const intro = game.locator('[role="img"][aria-label="Qwen Code"]');
  await expect(intro).toBeVisible();
  await page.waitForTimeout(500);
  await page.screenshot({
    path: testInfo.outputPath('waiting-minigame-intro.png'),
  });
  await expect(intro).toHaveAttribute('data-settling', 'true');
  await page.waitForTimeout(200);
  await page.screenshot({
    path: testInfo.outputPath('waiting-minigame-flight.png'),
  });
  await expect(intro).toHaveAttribute('data-landed', 'true');
  await page.screenshot({
    path: testInfo.outputPath('waiting-minigame-landed.png'),
  });

  await waitForGame(game);
  await expect(game.locator('[data-state]')).toHaveCount(44 * 7);
  await expect(game).toContainText('Score 0');
  await expect(game).toContainText('clear a column +50');
  await page.screenshot({
    path: testInfo.outputPath('waiting-minigame-board.png'),
  });

  await game.focus();
  await page.keyboard.press('Space');
  await expect(game).toContainText('Paused');
  await page.screenshot({
    path: testInfo.outputPath('waiting-minigame-paused.png'),
  });
  await page.keyboard.press('Space');
  await expect(game).not.toContainText('Paused');

  await page.keyboard.press('Escape');
  await expect(game).toHaveCount(0);
  await expect(trigger).toHaveAttribute('aria-expanded', 'false');

  // 【補足】ターン完了イベントを送ると、待ち状態ではなくなるのでトリガーボタンが消える。
  await daemon.sendEvent(turnCompleteEvent('prompt-e2e', { id: 11 }));
  await expect(trigger).toHaveCount(0);
});

test('keeps the game entry off without the games config', async ({
  page,
}, testInfo) => {
  // 【補足】ゲーム設定（localStorage）を入れない場合、6 秒待っても開始ボタンが現れず、
  // ヒートマップと Usage タブ（トークン使用量）だけが使えることを確認する。既定ではゲームを出さない仕様の担保。
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoSession(page, scenario, daemon);
  await startWaitingCard(page, daemon, 'Activity only');
  const game = page.locator('[data-component="waiting-minigame"]');

  await expect(game).toContainText('Q&A activity');
  await expect(
    game.locator('[data-component="waiting-minigame-start"]'),
  ).toHaveCount(0);
  await page.waitForTimeout(6_000);
  await expect(
    game.locator('[data-component="waiting-minigame-start"]'),
  ).toHaveCount(0);
  await game.getByRole('tab', { name: 'Usage' }).click();
  await expect(game).toContainText('Token usage');
});

test('keeps the intro blocks still and starts Snake with an apple', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await page.addInitScript(() => {
    window.localStorage.setItem('qwen-code-web-shell-waiting-games', '1');
  });
  await gotoSession(page, scenario, daemon);
  await startWaitingCard(page, daemon, 'Snake while waiting');
  const game = page.locator('[data-component="waiting-minigame"]');

  // 【補足】Math.random を 0.9 に固定してスネークを選ばせる。スネークのイントロではブロックが
  // 落下演出（data-settling）しないこと、盤面にリンゴ（data-state="3"）があることを確認する。
  const start = game.locator('[data-component="waiting-minigame-start"]');
  await expect(start).toBeVisible({ timeout: 8_000 });
  await forceRandom(page, 0.9);
  await start.click();
  const intro = game.locator('[role="img"][aria-label="Qwen Code"]');
  await expect(intro).toBeVisible();
  await page.waitForTimeout(700);
  await expect(intro).not.toHaveAttribute('data-settling', 'true');
  await page.screenshot({
    path: testInfo.outputPath('waiting-minigame-snake-intro.png'),
  });

  await waitForGame(game);
  await expect(game).toContainText('Arrows / WASD turn');
  await expect(game.locator('[data-state="3"]')).toContainText('🍎');
  await game.focus();
  await page.keyboard.press('Space');
  await expect(game).toContainText('Paused');
  await page.screenshot({
    path: testInfo.outputPath('waiting-minigame-snake.png'),
  });
});

test('renders the waiting card in dark theme and Chinese', async ({
  page,
}, testInfo) => {
  // 【補足】ダークテーマかつ中国語（zh-CN）UI でも待ち時間カードとゲームが正しく描画・翻訳されることを確認する。
  await page.addInitScript(() => {
    window.localStorage.setItem('qwen-code-web-shell-theme', 'dark');
    window.localStorage.setItem('qwen-code-web-shell-language', 'zh-CN');
    window.localStorage.setItem('qwen-code-web-shell-waiting-games', '1');
  });
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoSession(page, scenario, daemon);
  await startWaitingCard(page, daemon, 'Wait game');
  const game = page.locator('[data-component="waiting-minigame"]');

  await expect(game).toContainText('问答热度');
  const start = game.locator('[data-component="waiting-minigame-start"]');
  await expect(start).toBeVisible({ timeout: 8_000 });
  await page.waitForTimeout(250);
  await page.screenshot({
    path: testInfo.outputPath('waiting-minigame-dark-zh-heatmap.png'),
  });

  await forceRandom(page, 0.1);
  await start.click();
  await waitForGame(game);
  await expect(game).toContainText('得分 0');
  await page.screenshot({
    path: testInfo.outputPath('waiting-minigame-dark-zh.png'),
  });
  await game.screenshot({
    path: testInfo.outputPath('waiting-minigame-dark-zh-card.png'),
  });
});

test('keeps calendar days clickable next to the game entry with reduced motion', async ({
  page,
}, testInfo) => {
  // 【補足】OS の「視差効果を減らす」（prefers-reduced-motion: reduce）をエミュレートした状態で、
  // ゲーム開始ボタンの隣にあるカレンダーの日付セルがクリックできる（ボタンの当たり判定に覆われない）ことを確認する。
  // forceRandom(0) は WaitingMinigame.tsx が Math.random で選ぶ「ボタンを置く日付セル」の位置を固定するため。【推測】
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.addInitScript(() => {
    window.localStorage.setItem('qwen-code-web-shell-waiting-games', '1');
  });
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoSession(page, scenario, daemon);
  await forceRandom(page, 0);
  await startWaitingCard(page, daemon, 'Reduced motion');
  const game = page.locator('[data-component="waiting-minigame"]');

  const start = game.locator('[data-component="waiting-minigame-start"]');
  await expect(start).toBeVisible({ timeout: 8_000 });

  // The entry's forgiving hit area must not cover the calendar.
  // （訳）ゲーム開始ボタンの広めに取った当たり判定（hit area）がカレンダーを覆ってはいけない。
  // 【補足】日付セルをクリックしてもゲームが始まらない（イントロも盤面も出ない）ことで確認している。
  const populated = game
    .locator('[data-level]:not([data-empty="true"])')
    .first();
  await populated.hover();
  await expect(game.locator('[role="tooltip"]')).toBeVisible();
  await populated.click();
  await expect(
    game.locator('[role="img"][aria-label="Qwen Code"]'),
  ).toHaveCount(0);
  await expect(game.locator('[data-state]')).toHaveCount(0);
  await expect(start).toBeVisible();
});
