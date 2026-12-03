import { expect, test } from '@playwright/test';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  turnCompleteEvent,
  userTextEvent,
} from './utils/mockDaemon';

// 【補足】このファイルの役割: web-shell の会話表示で数式（KaTeX）が描画されることと、
// 数式経由のリンク（\href）が「信頼済み（trust）」扱いされないことを Playwright で検証する E2E テスト。
// 実デーモンは使わず、./utils/mockDaemon の installMockDaemon() が HTTP/SSE を横取りして
// シナリオどおりの会話イベント（ユーザー発話 → アシスタント応答 → ターン完了）を返す。
// 関連: Markdown 描画は client 側の Markdown/Mermaid レンダラー、KaTeX の trust オプション。

// 【補足】検証内容:
// 1. インライン数式 $x^2$、ブロック数式 $$...$$、Mermaid 図ノード内の数式がすべて KaTeX で描画される。
// 2. `$\href{...}{click}$` は KaTeX の trust が無効なので <a> リンクにならない（XSS・不審リンク対策）。
// 3. Object.prototype.trust = true を仕込み、プロトタイプ汚染（prototype pollution）で
//    「オプション未指定 → 継承した trust=true を読んでしまう」事故が起きないことも確かめる。
test('renders Markdown and Mermaid math without inherited trust', async ({
  page,
}, info) => {
  const scenario = createWebShellDaemonScenario({
    events: [
      userTextEvent('Show math.', { id: 1 }),
      assistantTextEvent(
        'Inline $x^2$.\n\n$$\ny = x + 1\n$$\n\n' +
          '```mermaid\nflowchart LR\nA["$$x^2$$"] --> B["ok"]\n```\n\n' +
          '$\\href{https://example.com/untrusted}{click}$',
        { id: 2 },
      ),
      turnCompleteEvent('math', { id: 3 }),
    ],
  });
  // 【補足】addInitScript はページのスクリプトより先に実行される。ここで全オブジェクトに
  // 継承される trust=true を定義し、KaTeX に渡す設定オブジェクトが継承プロパティを
  // 拾ってしまわないか（＝自前プロパティで明示的に false を持つか）を試す。
  await page.addInitScript(() => {
    Object.defineProperty(Object.prototype, 'trust', {
      value: true,
      configurable: true,
      writable: true,
    });
  });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(info.project.use.baseURL),
  });
  await page.goto(`/session/${scenario.sessionId}?lang=en`);
  // 【補足】SSE 接続を待ってから replay 完了イベントを送ると、クライアントは
  // 「過去イベントの再生が終わった」とみなして会話を確定表示する。
  await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId: scenario.sessionId,
      replayedCount: scenario.events.length,
    }),
  );
  // 【補足】期待値: ブロック数式 1 個（.katex-display）、Mermaid SVG 内の数式 1 個、
  // KaTeX 要素は合計 4 個（インライン・ブロック・Mermaid・\href 部分の文字描画）で、
  // untrusted な URL への <a> は 0 個。
  await expect(page.locator('.katex-display')).toHaveCount(1);
  await expect(page.locator('svg .katex')).toHaveCount(1);
  await expect(page.locator('.katex')).toHaveCount(4);
  await expect(
    page.locator('a[href="https://example.com/untrusted"]'),
  ).toHaveCount(0);
});
