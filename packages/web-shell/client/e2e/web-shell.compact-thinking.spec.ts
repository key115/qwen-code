import { expect, test, type Page, type TestInfo } from '@playwright/test';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  thoughtTextEvent,
  toolCallEvent,
  turnCompleteEvent,
  userTextEvent,
  type MockDaemonController,
  type WebShellDaemonScenario,
} from './utils/mockDaemon';

// 【補足】このファイルの役割: トランスクリプトの「コンパクト表示（compact view）」で、
// LLM の思考（thinking）ブロックやツール呼び出しグループがどうまとめて表示されるかを検証する E2E テスト。
// - コンパクト表示: ツール呼び出しなどの中間ステップを 1 行の折りたたみ行（collapse row）にまとめる表示モード。
//   アプリ全体で CompactModeContext（React Context）により有効化される。
// - utils/mockDaemon.ts のモックデーモンを使い、SSE で thought（思考）/assistant テキスト/ツール呼び出しの
//   イベントを流して表示を確認する。

// 【補足】ストリーミング中の思考表示の検証:
// 1. 入力欄からプロンプトを送信し、モックがプロンプト要求を 1 件受けたことを確認する。
// 2. 思考テキストを流すと "Thinking" 行が表示され、思考本文は折りたたまれたまま（画面に出ない）。
// 3. 回答テキストが流れ始めると "Thinking" ラベルが完了表示に変わり、折りたたみ行（"Processing"）は残る。
test('compact view keeps the thinking block visible while streaming', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario({});
  const daemon = await installScenario(page, scenario, testInfo);

  await gotoSession(page, scenario, daemon);

  await fillComposer(page, 'Ping from tmp compact test');
  await page.locator('[data-web-shell-composer-submit]').click();
  await expect.poll(() => daemon.promptRequests().length).toBe(1);

  // The thinking phase shows the thinking block as its own row; the thought
  // content stays collapsed and the top collapse row keeps its generic live
  // label.
  //
  // 日本語
  // 思考フェーズでは思考ブロックが独立した行として表示される。思考の本文は折りたたまれたままで、
  // 上部の折りたたみ行は汎用のライブラベル（"Processing"）のままになる。
  // 【補足】sse.split() は 1 つのイベントを細かいバイト片に分割して送る（utils/sseTransport.ts）。
  // クライアントが分割されたフレームを正しく組み立て直せることも同時に確かめている。
  await daemon.sse.split(
    thoughtTextEvent('private chain of thought about the weather'),
  );
  const list = page.locator('[data-web-shell-message-list]');
  await expect(list).toContainText('Thinking', { timeout: 5000 });
  await expect(list).toContainText('Processing');
  await expect(list).not.toContainText('private chain of thought');

  // Thinking ends once the assistant starts answering: the block's live label
  // flips to its completed summary while the collapse row stays.
  //
  // 日本語
  // アシスタントが回答を始めた時点で思考は終わる。ブロックのライブラベルは完了時の要約に切り替わり、
  // 折りたたみ行はそのまま残る。
  await daemon.sse.split(assistantTextEvent('the weather is rainy'));
  await expect(list).not.toContainText('Thinking', { timeout: 5000 });
  await expect(list).toContainText('Processing');
});

test('compact view merges an agent group and a following tool into one summary row', async ({
  page,
}, testInfo) => {
  // The background agent keeps its own tool group, so the agent group and the
  // grep group only collapse into one aggregate summary row when the
  // app-level CompactModeContext stays on — flipping that provider to false
  // renders two standalone groups and this assertion fails.
  //
  // 日本語
  // バックグラウンドのエージェントは独自のツールグループを持つ。そのため、エージェントのグループと
  // grep のグループが 1 つの集約要約行にまとまるのは、アプリレベルの CompactModeContext が
  // 有効なままのときだけである。この Provider を false にすると 2 つの独立したグループとして
  // 描画され、このアサーションは失敗する。
  // 【補足】つまりこのテストは「CompactModeContext がアプリ全体で有効になっていること」の回帰テストでもある。
  // 期待値 'Ran 1 agent · Ran 1 tool' は、エージェント 1 件とツール 1 件をまとめた要約行の文言。
  const scenario = createWebShellDaemonScenario({
    events: [
      userTextEvent('Audit the schema and grep the logs.', { id: 1 }),
      toolCallEvent(
        'call-agent-audit',
        'Agent',
        {
          description: 'Audit the schema drift between services',
          run_in_background: true,
        },
        { id: 2 },
      ),
      toolCallEvent(
        'call-grep-logs',
        'grep_search',
        { pattern: 'compact' },
        {
          id: 3,
        },
      ),
      turnCompleteEvent('prompt-compact-merge', { id: 4 }),
    ],
  });
  const daemon = await installScenario(page, scenario, testInfo);

  await gotoSession(page, scenario, daemon);

  const list = page.locator('[data-web-shell-message-list]');
  await expect(list).toContainText('Ran 1 agent · Ran 1 tool', {
    timeout: 5000,
  });
});

// 【補足】以下はこのファイル内のテスト共通ヘルパー。
// installScenario: Playwright の baseURL を渡してモックデーモンを登録する（page.goto より前に呼ぶ必要がある）。
async function installScenario(
  page: Page,
  scenario: WebShellDaemonScenario,
  testInfo: TestInfo,
): Promise<MockDaemonController> {
  return installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
}

// 【補足】gotoSession: セッション画面を開き、次の順で「操作可能な状態」まで待つ。
// 1. ゲート（起動待ち画面。data-web-shell-gate 属性付き）ではない本体ルートが表示される。
// 2. アプリがそのセッションの SSE 接続を張る。
// 3. 履歴再生完了（replay complete）イベントを送り、"Loading..." 表示が消えるのを待つ。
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

// 【補足】fillComposer: 入力欄は CodeMirror エディタ（.cm-content）なので、input.fill() ではなく
// クリック → 全選択（macOS は Meta+A、それ以外は Control+A）→ キー入力で既存内容を置き換える。
async function fillComposer(page: Page, text: string): Promise<void> {
  const editor = page.locator('[data-web-shell-composer-editor] .cm-content');
  await editor.click();
  await page.keyboard.press(
    process.platform === 'darwin' ? 'Meta+A' : 'Control+A',
  );
  await page.keyboard.type(text);
}
