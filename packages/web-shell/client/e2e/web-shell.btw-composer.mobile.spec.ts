// 【補足】このファイルの役割: モバイル環境での「サイド質問（/btw = by the way）」入力の E2E テスト。
// /btw はメインの会話（タスク）を止めずに、横で短い質問をしてその場で答えをもらう機能。答えは
// メインの会話履歴には入らない。モバイルでは入力欄が CodeMirror ではなく素の textarea になり、
// 「＋」（Add）ボタンのドロワーから「Ask a side question」を選ぶと入力中の文の先頭に /btw が付く。
// ファイル名が *.mobile.spec.ts なので、playwright.config.ts のモバイル用プロジェクトでだけ実行される。
// デスクトップ版の詳細な検証は web-shell.btw-composer.spec.ts。
import { expect, test } from '@playwright/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
} from './utils/mockDaemon';

test('mobile Add drawer prepares a side question and restores textarea focus @smoke', async ({
  page,
}, testInfo) => {
  // 【補足】検証の流れ:
  // 1. モバイルでは textarea 入力欄（CodeMirror の .cm-editor は無い）
  // 2. ドロワーの「Ask a side question」をタップすると、ドロワーが閉じて入力欄にフォーカスが戻り、
  //    文頭に /btw が付く。この時点ではまだ何も送信しない（下書きの準備だけ）
  // 3. 送信すると /btw/stream に 1 回だけ POST され、答えが表示される。通常のプロンプト送信や
  //    メインタスクのキャンセル、旧形式の /btw（非ストリーミング）は呼ばれない
  // 4. シェルモード（! で始まるコマンド入力モード）に切り替えると、/btw 項目はドロワーから消える
  // scenario の btwAnswer は、モックデーモンが /btw に返す答えの文字列。
  const answer = 'A mobile side answer.';
  const scenario = createWebShellDaemonScenario({ btwAnswer: answer });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.goto(`/session/${scenario.sessionId}`);
  await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({ sessionId: scenario.sessionId }),
  );
  const editor = page.locator('textarea[data-web-shell-composer-editor]');
  await expect(editor).toBeVisible();
  await expect(page.locator('.cm-editor')).toHaveCount(0);
  await editor.fill('What does this mean?');
  await page.getByTestId('composer-add-menu-trigger').tap();
  const action = page.getByTestId('composer-add-menu-btw');
  await expect(action).toContainText('Ask a side question');
  await expect(action).toContainText('/btw');
  await action.scrollIntoViewIfNeeded();
  await page.screenshot({
    animations: 'disabled',
    path: testInfo.outputPath('btw-mobile-menu.png'),
  });
  await action.tap();
  await expect(page.locator('[data-web-shell-mobile-add-menu]')).toBeHidden();
  await expect(editor).toBeFocused();
  await expect(editor).toHaveValue('/btw What does this mean?');
  expect(daemon.promptRequests()).toHaveLength(0);
  expect(
    daemon.requests.filter((r) => r.path.endsWith('/btw/stream')),
  ).toHaveLength(0);
  await page.locator('[data-web-shell-composer-submit]').tap();
  await expect(page.getByText(answer, { exact: true })).toBeVisible();
  expect(
    daemon.requests.filter(
      (r) => r.method === 'POST' && r.path.endsWith('/btw/stream'),
    ),
  ).toHaveLength(1);
  expect(daemon.promptRequests()).toHaveLength(0);
  expect(
    daemon.requests.filter((r) => r.path.endsWith('/cancel')),
  ).toHaveLength(0);
  await page.screenshot({
    animations: 'disabled',
    path: testInfo.outputPath('btw-mobile-answer.png'),
  });

  expect(
    daemon.requests.filter(
      (request) => request.method === 'POST' && /\/btw$/.test(request.path),
    ),
  ).toHaveLength(0);
  await page.getByTestId('composer-add-menu-trigger').tap();
  await page.getByRole('button', { name: 'Shell mode', exact: true }).tap();
  await page.getByTestId('composer-add-menu-trigger').tap();
  await expect(page.locator('[data-web-shell-mobile-add-menu]')).toBeVisible();
  await expect(page.getByTestId('composer-add-menu-btw')).toHaveCount(0);
});
