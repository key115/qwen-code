import { expect, test } from '@playwright/test';
import type { DaemonSessionContextUsageStatus } from '@qwen-code/sdk/daemon';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
} from './utils/mockDaemon';

// 【補足】このファイルの役割: `/context` コマンドで表示される「コンテキスト使用状況（Context Usage）」カードが、
// 非常に大きなデータ（MCP ツール 800 件・JSON で 100KB 超）でも欠けずに読めることを検証する E2E テスト。
// - Context Usage カード: LLM のコンテキストウィンドウ（context window）のうち、システムプロンプト・ツール定義・
//   メモリファイル・会話履歴などがそれぞれ何トークン使っているかを内訳表示する UI
//   （components/messages/ContextUsageMessage.tsx）。
// - デーモンの `/session/:id/context-usage` API は page.route() で差し替え、巨大なレスポンスを返す。
// - utils/mockDaemon.ts のモックデーモンでセッションの SSE 接続を模擬する。

// 【補足】モバイル幅（390px）とデスクトップ幅（1200px）の 2 通りで同じテストを生成する。
// Java の JUnit でいうパラメータ化テストに相当し、for ループの中で test() を呼ぶと幅ごとに別テストとして登録される。
// タイトルの `@smoke` はスモークテスト（最低限の動作確認）用のタグで、`--grep @smoke` で絞り込み実行できる。
for (const width of [390, 1200]) {
  test(`large context details stay readable at ${width}px @smoke`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width, height: 844 });
    const scenario = createWebShellDaemonScenario();
    const daemon = await installMockDaemon(page, scenario, {
      baseURL: String(testInfo.project.use.baseURL),
    });
    // 【補足】長い名前（中国語を含むマルチバイト文字入り）の MCP ツールを 800 件作る。
    // マルチバイト文字を含めるのは、途中で文字列を切り詰めると文字化け（'�'）が起きうるため、その検出用。
    const tools = Array.from({ length: 800 }, (_, i) => ({
      name: `server_${i}__查询资源_${'lookup_resource_description_'.repeat(2)}`,
      tokens: 100,
    }));
    const status: DaemonSessionContextUsageStatus = {
      v: 1,
      sessionId: scenario.sessionId,
      workspaceCwd: scenario.workspaceCwd,
      usage: {
        modelName: 'qwen-context-test',
        totalTokens: 100000,
        contextWindowSize: 128000,
        breakdown: {
          systemPrompt: 5000,
          builtinTools: 1000,
          mcpTools: 80000,
          memoryFiles: 1000,
          skills: 1000,
          messages: 12000,
          freeSpace: 28000,
          autocompactBuffer: 10000,
        },
        builtinTools: [],
        mcpTools: tools,
        memoryFiles: [],
        skills: [],
        showDetails: true,
      },
      formattedText: tools
        .map(({ name, tokens }) => `${name}: ${tokens} tokens`)
        .join('\n'),
    };
    // 【補足】前提確認: レスポンスが 100,000 文字を超える巨大データであること。
    // これより小さいとテストが「大きなデータでも切り詰められない」ことを検証できなくなるため、先に保証しておく。
    expect(JSON.stringify(status).length).toBeGreaterThan(100000);
    // 【補足】Playwright の page.route() でブラウザからの HTTP リクエストを横取りし、上の status を JSON で返す。
    // 実デーモンを起動せずに `/context` の API 応答を固定できる。
    await page.route('**/session/*/context-usage*', (route) =>
      route.fulfill({ json: status }),
    );
    await page.goto(`/session/${encodeURIComponent(scenario.sessionId)}`);
    const connection = await daemon.sse.waitForConnection(scenario.sessionId);
    await daemon.sendEvent(
      replayCompleteEvent({
        sessionId: connection.sessionId,
        replayedCount: 0,
      }),
    );
    await expect(page.getByText('Loading...')).toHaveCount(0);
    // 【補足】幅ごとに `/context -d` と `/context detail` を使い分け、詳細表示の 2 つの書き方の両方をカバーする。
    // 入力欄は CodeMirror エディタなので、`.cm-content` 要素に fill() で文字を入れる。
    const editor = page.locator('[data-web-shell-composer-editor] .cm-content');
    await editor.fill(width === 390 ? '/context -d' : '/context detail');
    await page
      .getByRole('button', { name: 'Send message', exact: true })
      .click();
    const card = page.getByRole('group', {
      name: 'Context Usage',
      exact: true,
    });
    await expect(card).toBeVisible();
    // 【補足】先頭（0 番目）と末尾（799 番目）のツール名が両方ともちょうど 1 回表示されることを確認する。
    // 末尾が出ていれば、途中で打ち切られず全件描画されたことになる。
    await expect(card.getByText(tools[0].name, { exact: true })).toHaveCount(1);
    await expect(card.getByText(tools[799].name, { exact: true })).toHaveCount(
      1,
    );
    // 【補足】メッセージ一覧に次のものが出ていないことを確認する:
    // - 'web-shell:context-usage:v1:': カードの内部識別子（SENTINEL）。解析に失敗すると生データとして表示されてしまう。
    // - '[truncated]': 長すぎるとして切り詰められた印。
    // - '�': マルチバイト文字の途中で切れたときに出る置換文字（文字化け）。
    // 最後に末尾ツールまでスクロールして実際に見える（はみ出して隠れていない）ことも確認する。
    const messages = page.locator('[data-web-shell-message-list]');
    await expect(messages).not.toContainText('web-shell:context-usage:v1:');
    await expect(messages).not.toContainText('[truncated]');
    await expect(messages).not.toContainText('�');
    await card
      .getByText(tools[799].name, { exact: true })
      .scrollIntoViewIfNeeded();
    await expect(
      card.getByText(tools[799].name, { exact: true }),
    ).toBeVisible();
  });
}
