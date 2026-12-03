import { expect, test } from '@playwright/test';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  turnCompleteEvent,
  userTextEvent,
} from './utils/mockDaemon';

// 【補足】このファイルの役割: Web Shell のトランスクリプト（会話履歴の表示領域）で、
// コードブロックのシンタックスハイライト（Shiki ライブラリ）が「画面付近のブロックだけ」
// 遅延適用されることを Playwright の E2E テストで確認する。
// - 対象実装: packages/web-shell/client/components/messages/Markdown.tsx。
//   IntersectionObserver（要素が画面に入ったかを監視するブラウザ API）に
//   rootMargin: '200px 0px' を指定し、表示領域の上下 200px 以内に来たブロックだけハイライトする。
// - 実デーモン（qwen のバックエンド）は使わず、utils/mockDaemon.ts の installMockDaemon() で
//   HTTP/SSE 通信を差し替えたモックに対してブラウザを動かす。
// - これが無いと、長い履歴を再生（replay）したときに全コードブロックを一度にハイライトし、
//   初期表示が重くなる退行（regression）に気付けない。

// 【補足】検証の流れ:
// 1. 18 行の TypeScript コードブロックを 40 個含むアシスタント応答を履歴として用意する。
// 2. 初期表示ではハイライト済み（.shiki クラスを持つ）ブロックが半数未満であることを確認する。
// 3. 18 番目のブロックを「画面下端の 100px 下」までスクロールさせ、まだ画面外でも
//    スクロールマージン内に入った時点でハイライトされることを確認する。
// test 名末尾の @smoke はタグで、`--grep @smoke` でスモークテストだけを選んで実行するために使う。
test('warms Shiki within the transcript scroll margin, not for the entire replay @smoke', async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 650, height: 620 });
  // 【補足】'~~~ts' で囲んだ Markdown のフェンスドコードブロックを 40 個連結した文字列を作る。
  // Array.from({ length: n }, fn) は Java の IntStream.range(0, n).mapToObj(fn) に相当する。
  const blockCount = 40;
  const markdown = Array.from({ length: blockCount }, (_, i) =>
    [
      '~~~ts',
      ...Array.from(
        { length: 18 },
        (_, line) => `const example_${i}_${line} = ${line};`,
      ),
      '~~~',
    ].join('\n'),
  ).join('\n\n');
  const scenario = createWebShellDaemonScenario({
    events: [
      userTextEvent('Show 40 examples', { id: 1 }),
      assistantTextEvent(markdown, { id: 2 }),
      turnCompleteEvent('highlight-replay', { id: 3 }),
    ],
  });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(info.project.use.baseURL),
  });
  await page.goto(`/session/${scenario.sessionId}?lang=en`);
  // 【補足】アプリがセッションの SSE（Server-Sent Events）接続を張るのを待ち、
  // 「履歴再生が完了した」イベントを送って、クライアントに通常表示へ移らせる。
  await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId: scenario.sessionId,
      replayedCount: scenario.events.length,
    }),
  );
  const list = page.locator('[data-web-shell-message-list]');
  const blocks = list.locator('[data-selection-code-language="typescript"]');
  await expect(blocks).toHaveCount(blockCount);
  await expect(list.locator('.shiki').first()).toBeVisible();
  // 【補足】画面から遠い 18 番目のブロックは、初期状態ではまだハイライトされていないはず。
  // 全体でもハイライト済みが半数未満であれば「全件一括ハイライト」していないと判断できる。
  const target = blocks.nth(17);
  await expect(target.locator('.shiki')).toHaveCount(0);
  const initial = await list.locator('.shiki').count();
  expect(initial).toBeLessThan(blockCount / 2);
  // 【補足】evaluate() のコールバックはブラウザ内で実行される（Node 側の変数は参照できない）。
  // ブロック上端が「スクロール領域の下端から 100px 下」に来るよう scrollTop を調整する。
  // つまり画面外だが、Markdown.tsx の rootMargin（200px）の内側に入る位置。
  // 末尾の `!` は TypeScript の非 null アサーションで、closest() が null でないと宣言している。
  await target.evaluate((element) => {
    const root = element.closest('[data-web-shell-message-list]')!;
    root.scrollTop +=
      element.getBoundingClientRect().top -
      root.getBoundingClientRect().bottom -
      100;
  });
  await expect(target.locator('.shiki')).toHaveCount(1);
  // 【補足】ハイライトされた時点でもブロックはまだ画面外（gap > 0）かつマージン内（< 200px）
  // であることを確かめ、「画面に入ってから」ではなく「手前で先読み（warm）」していることを保証する。
  const gap = await target.evaluate((element) => {
    const root = element.closest('[data-web-shell-message-list]')!;
    return (
      element.getBoundingClientRect().top - root.getBoundingClientRect().bottom
    );
  });
  expect(gap).toBeGreaterThan(0);
  expect(gap).toBeLessThan(200);
  // 【補足】初期ハイライト数をテストレポートの注釈（annotation）に残し、性能の推移を後から追えるようにする。
  info.annotations.push({
    type: 'initial highlighted code blocks',
    description: String(initial),
  });
});
