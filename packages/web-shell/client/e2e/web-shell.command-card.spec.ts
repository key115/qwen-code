import { expect, test } from '@playwright/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  toolCallEvent,
  turnCompleteEvent,
  userTextEvent,
} from './utils/mockDaemon';

// 【補足】このファイルの役割: トランスクリプト内に表示されるシェルコマンドカード
// （run_shell_command ツールの実行結果を表示する [data-shell-command-card] 要素）の E2E テスト。
// - 完了済みコマンド: 出力と命令の分離表示、折りたたみ（<details>/<summary>）、コピー、失敗/タイムアウト表示、
//   長い出力の高さ制限（max-height 200px）、モバイル幅での横はみ出し無し。
// - 実行中コマンド: 出力スナップショット（rawOutput.ansiOutput）の描画と、ユーザーが上にスクロール
//   するまでは末尾に自動追従する（follow output）挙動。
// - UI 文言は ?language=zh-CN で中国語表示にして検証している（例: '运行命令'=コマンド実行、
//   '输出'=出力、'命令'=コマンド、'执行详情'=実行詳細、'复制命令'=コマンドをコピー、'展开步骤'=手順を展開）。
// utils/mockDaemon.ts のモックデーモンが履歴イベントを SSE で再生する。

// 【補足】テストデータ: 1 行が非常に長いシェルコマンド、その出力、タイムアウト時の長い出力（40 行）。
const command =
  'for i in $(seq 40); do code=$(curl -s -o /dev/null -w "%{http_code}" http://127.0.0.1:5300/health); if [ "$code" = "200" ]; then echo "health OK"; break; fi; sleep 1; done';
const output = 'health OK after 1s\nfinal: 200\n{"status":"ok"}';
const timeoutOutput =
  'Command timed out after 1000ms before it could complete.' +
  '\npartial output'.repeat(40);

// 【補足】run_shell_command の rawOutput（ツール実行結果の構造化データ）を作るファクトリ。
// exitCode が 0 以外なら outcome は 'failed'。pid などは「実行詳情」を開いたときだけ見えるはずの値。
// アロー関数の引数デフォルト値（exitCode = 0）や `string | null`（ユニオン型）は Java の
// オーバーロード/Nullable に相当する書き方。
const shellResult = (
  output: string,
  exitCode = 0,
  error: string | null = null,
) => ({
  type: 'shell_result',
  version: 1,
  text: output,
  output,
  directory: '/workspace',
  exitCode,
  signal: null,
  pid: 72187,
  error,
  outcome: exitCode ? 'failed' : 'completed',
  notices: [],
  truncated: false,
  outputFiles: [],
});

// 【補足】完了済みシェルカードの総合テスト。履歴は 3 ターン（成功 / 終了コード 2 の失敗 / タイムアウト）。
// クリップボードを読むために clipboard-read/write 権限をブラウザコンテキストに付与している。
test('shell card separates output, reveals and copies commands, and retains failures @smoke', async ({
  page,
  context,
}, testInfo) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const scenario = createWebShellDaemonScenario({
    events: [
      userTextEvent('Check daemon health', { id: 1 }),
      toolCallEvent(
        'health',
        'run_shell_command',
        { command, description: 'Wait for daemon health' },
        {
          id: 2,
          rawOutput: shellResult(output),
        },
      ),
      turnCompleteEvent('health-turn', { id: 3 }),
      userTextEvent('Check a failed command', { id: 4 }),
      toolCallEvent(
        'failure',
        'run_shell_command',
        { command: 'cat missing.txt', description: 'Read missing file' },
        {
          id: 5,
          rawOutput: shellResult(
            'cat: missing.txt: No such file',
            2,
            'permission denied',
          ),
        },
      ),
      turnCompleteEvent('failure-turn', { id: 6 }),
      userTextEvent('Check timeout', { id: 7 }),
      toolCallEvent(
        'timeout',
        'run_shell_command',
        { command: 'sleep 5', description: 'Wait briefly' },
        {
          id: 8,
          rawOutput: {
            output: timeoutOutput,
          },
        },
      ),
      turnCompleteEvent('timeout-turn', { id: 9 }),
    ],
  });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.goto(`/session/${scenario.sessionId}?language=zh-CN`);
  await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId: scenario.sessionId,
      replayedCount: scenario.events.length,
    }),
  );
  // 【補足】各ターンのツール呼び出しは「手順を展開」ボタンで折りたたまれている（3 ターン中 2 つが対象【推測】）。
  // 展開すると残りが 1 つに減ることを確認し、残りも開いてから成功カードを開く。
  const collapsedSteps = page.getByRole('button', {
    name: '展开步骤',
    exact: true,
  });
  await expect(collapsedSteps).toHaveCount(2);
  await collapsedSteps.first().click();
  await expect(collapsedSteps).toHaveCount(1);
  await collapsedSteps.first().click();
  await page
    .getByRole('button', { name: 'Wait for daemon health', exact: true })
    .click();
  const health = page.locator('[data-transcript-tool-call-id="health"]');
  const card = health.locator('[data-shell-command-card]');
  await expect(card).toBeVisible();
  await expect(card.locator('[class*="expandedCardTitle"]')).toHaveText(
    '运行命令',
  );
  await expect(card.locator('[class*="shellDetails"] > pre')).toHaveText(
    output,
  );
  await expect(card.locator('[class*="shellDetails"] > pre')).toBeVisible();
  // 【補足】出力セクションは <summary> のクリックでも Enter キーでも開閉できる（キーボード操作のアクセシビリティ確認）。
  const outputSummary = card.locator('summary').filter({ hasText: /^输出$/ });
  await outputSummary.click();
  await expect(card.locator('[class*="shellDetails"] > pre')).toBeHidden();
  await outputSummary.press('Enter');
  await expect(card.locator('[class*="shellDetails"] > pre')).toBeVisible();
  await expect(card).toContainText('执行成功');
  await expect(card.getByText(command, { exact: true })).toBeVisible();
  await expect(card.locator('summary')).toHaveText([
    '命令',
    '输出',
    '执行详情',
  ]);
  // 【補足】PID（72187）は「実行詳細」セクションを開くまで隠れている。
  await expect(card.getByText('72187', { exact: true })).toBeHidden();
  // 【補足】コピー後に実際のクリップボード内容を読み、成功アイコン（lucide-check）に変わることを確認する。
  // 出力コピーボタンはアイコンのみ（テキスト空）で、コピー内容は画面上の出力テキストと一致する。
  await card.getByRole('button', { name: '复制命令' }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
    command,
  );
  await expect(
    card.getByRole('button', { name: '复制命令' }).locator('.lucide-check'),
  ).toBeVisible();
  const outputCopy = card.getByRole('button', { name: '复制输出' });
  await expect(outputCopy).toHaveText('');
  await outputCopy.click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
    await card.locator('[class*="shellDetails"] > pre').innerText(),
  );
  await expect(outputCopy.locator('.lucide-check')).toBeVisible();
  await card.screenshot({
    path: testInfo.outputPath('command-card-success.png'),
  });
  await card
    .locator('summary')
    .filter({ hasText: /^命令$/ })
    .focus();
  await page.keyboard.press('Enter');
  await expect(card.getByText(command, { exact: true })).toBeHidden();
  await page.keyboard.press('Enter');
  await expect(card.getByText(command, { exact: true })).toBeVisible();
  // 【補足】コマンド欄と出力欄の幅が 1px 未満の差で揃っていること（レイアウトの一貫性）を確認する。
  const commandBounds = await card
    .getByText(command, { exact: true })
    .boundingBox();
  const outputBounds = await card
    .locator('[class*="shellDetails"] > pre')
    .boundingBox();
  expect(commandBounds).not.toBeNull();
  expect(outputBounds).not.toBeNull();
  expect(Math.abs(commandBounds!.width - outputBounds!.width)).toBeLessThan(1);
  await card.locator('summary').filter({ hasText: '执行详情' }).click();
  await expect(card.getByText('72187', { exact: true })).toBeVisible();
  await card.screenshot({
    path: testInfo.outputPath('command-card-expanded.png'),
  });
  // 【補足】失敗カード: 「退出码 2」（終了コード 2）とエラー文言が表示されること。
  await page
    .getByRole('button', { name: 'Read missing file', exact: true })
    .click();
  const failure = page.locator(
    '[data-transcript-tool-call-id="failure"] [data-shell-command-card]',
  );
  await expect(failure).toContainText('退出码 2');
  await expect(
    failure.getByText('permission denied', { exact: true }),
  ).toBeVisible();
  await failure.screenshot({
    path: testInfo.outputPath('command-card-failure.png'),
  });
  // 【補足】タイムアウトカード: rawOutput が shell_result 形式でなく output だけでも出力を表示でき、
  // 長い出力は max-height 200px に制限されて内部スクロール（scrollHeight > clientHeight）になること。
  // コマンド欄と実行詳細（<dl>）にも同じ高さ制限が掛かっていることを確認する。
  await page.getByRole('button', { name: 'Wait briefly', exact: true }).click();
  await expect(
    page
      .locator(
        '[data-transcript-tool-call-id="timeout"] [class*="shellDetails"] > pre',
      )
      .first(),
  ).toHaveText(timeoutOutput);
  const timeoutPre = page
    .locator(
      '[data-transcript-tool-call-id="timeout"] [class*="shellDetails"] > pre',
    )
    .first();
  await expect(timeoutPre).toHaveCSS('max-height', '200px');
  const heights = await timeoutPre.evaluate((el) => ({
    client: el.clientHeight,
    scroll: el.scrollHeight,
    outer: el.getBoundingClientRect().height,
  }));
  expect(heights.outer).toBe(200);
  expect(heights.scroll).toBeGreaterThan(heights.client);
  await expect(card.getByText(command, { exact: true })).toHaveCSS(
    'max-height',
    '200px',
  );
  await expect(card.locator('dl')).toHaveCSS('max-height', '200px');
  // 【補足】モバイル幅でもページ全体が横スクロールしない（カードがはみ出さない）こと。
  await page.setViewportSize({ width: 390, height: 844 });
  await card.scrollIntoViewIfNeeded();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
  await card.screenshot({
    path: testInfo.outputPath('command-card-mobile.png'),
  });
});

// 【補足】実行中シェルカードのテスト。
// 1. 'tool_call'（status: in_progress）で 40 行の出力スナップショットを持つ実行中カードを履歴に置く。
// 2. 出力は ansiOutput（色付き行の配列）から描画され、JSON 文字列のまま表示されないこと。
// 3. 初期状態では末尾に追従している（下端までの残りが 24px 未満）。
// 4. ユーザーが先頭までスクロールしたら、新しい出力（50 行）が来ても scrollTop=0 のまま追従しない。
//    出力を含まない進捗のみの更新（shellProgress）でも位置は変わらない。
// 5. 再び末尾までスクロールすると追従が再開し、60 行目まで来ても下端に張り付く。
// 6. 実行詳細に「输出行数」（出力行数）が表示される。
test('running shell renders snapshots and follows output until the reader scrolls up', async ({
  page,
}, testInfo) => {
  let id = 1;
  // 【補足】ここでは mockDaemon のヘルパーを使わず、ACP（Agent Client Protocol）由来の
  // session_update イベントを直接組み立てる。`as const` はリテラル型（1 や 'session_update'）として
  // 型を固定し、イベントの判別可能ユニオン型に合わせるための TypeScript 構文。
  // frame(n) は n 行の出力スナップショット、update() は tool_call_update イベントを作り id を採番する。
  const sessionUpdateEvent = (update: Record<string, unknown>, id: number) => ({
    v: 1 as const,
    type: 'session_update' as const,
    id,
    data: { update },
  });
  const frame = (count: number) => ({
    ansiOutput: Array.from({ length: count }, (_, i) => [
      { text: `line ${i}`, fg: '#00ff00' },
    ]),
    totalLines: count,
    totalBytes: count * 10,
  });
  const update = (rawOutput: Record<string, unknown>) =>
    sessionUpdateEvent(
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'live-shell',
        status: 'in_progress',
        rawOutput,
      },
      ++id,
    );
  const scenario = createWebShellDaemonScenario({
    events: [
      sessionUpdateEvent(
        {
          sessionUpdate: 'tool_call',
          toolCallId: 'live-shell',
          toolName: 'run_shell_command',
          title: 'Run live output',
          kind: 'execute',
          status: 'in_progress',
          rawInput: { command: 'long-running-check', timeout: 120000 },
          rawOutput: frame(40),
        },
        id,
      ),
      { ...replayCompleteEvent({ sessionId: 'test-session' }), id: ++id },
    ],
  });
  const daemon = await installMockDaemon(page, scenario);
  await page.goto('/session/test-session?language=zh-CN&theme=light');
  await daemon.sse.waitForConnection('test-session');
  await page.getByRole('button', { name: /正在执行 运行命令/ }).click();
  const card = page.locator('[data-shell-command-card]');
  await expect(card).toBeVisible();
  await expect(card).toContainText('运行中');
  const output = card.locator('[class*="shellDetails"] > pre');
  await expect(output).toContainText('line 39');
  await expect(output).not.toContainText('ansiOutput');
  await expect
    .poll(() =>
      output.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight),
    )
    .toBeLessThan(24);
  // 【補足】scrollTop を直接変えてもスクロールイベントは自動では飛ばないので、手動で dispatch して
  // アプリの「ユーザーがスクロールした」判定を発火させる。
  await output.evaluate((el) => {
    el.scrollTop = 0;
    el.dispatchEvent(new Event('scroll', { bubbles: true }));
  });
  await daemon.burstEvents([update(frame(50))]);
  await expect(output).toContainText('line 49');
  await daemon.burstEvents([
    sessionUpdateEvent(
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'live-shell',
        status: 'in_progress',
        _meta: { shellProgress: { type: 'shell_progress', elapsedMs: 30000 } },
      },
      ++id,
    ),
  ]);
  await expect(output).toContainText('line 49');
  expect(await output.evaluate((el) => el.scrollTop)).toBe(0);
  await output.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
    el.dispatchEvent(new Event('scroll', { bubbles: true }));
  });
  await daemon.burstEvents([update(frame(60))]);
  await expect(output).toContainText('line 59');
  await expect
    .poll(() =>
      output.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight),
    )
    .toBeLessThan(24);
  await card.locator('summary').filter({ hasText: '执行详情' }).click();
  await expect(card).toContainText('输出行数');
  await card.screenshot({
    path: testInfo.outputPath('command-card-running.png'),
  });
});
