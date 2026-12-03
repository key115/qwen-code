import { expect, test, type Page } from '@playwright/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
} from './utils/mockDaemon';

// 【補足】このファイルの役割: Web Shell（ブラウザ版 UI）の「グローバルターンナビゲーション」
// （会話履歴の横に出る縦長のレール。各ターン＝ユーザーの 1 回の質問に 1 つの目盛り tick がある）が、
// トランスクリプト（会話履歴）のスクロール位置に追従してハイライトを動かすことを検証する
// Playwright の E2E テスト。
// - 本物のデーモン（qwen serve のバックエンド）は使わず、./utils/mockDaemon.ts の
//   installMockDaemon() が HTTP / SSE を横取りして偽の応答を返す。
// - /turn-index（ターン一覧 API）だけはこのテスト内で page.route() により独自に応答する。
// - 主な観点: スクロールで aria-current（現在位置）の目盛りが移動するか、レール自体も
//   端までスクロールして目盛りが見え続けるか、画面幅が狭いときにレールが隠れ、広げると復帰するか。

// 【補足】40 ターン（= ユーザー発言 40 + 応答 40 の 80 レコード）を用意し、
// レールが一画面に収まらずスクロールが必要になる量にしている。
const TURNS = 40;

// 【補足】SSE で流す session_update イベントを 1 件作る。偶数番がユーザー発言、
// 奇数番がエージェント応答。_meta の recordId はトランスクリプト上のレコード ID で、
// /turn-index が返す turnId（record-0, record-2, ...）と対応付けるために使われる。
// `1 as const` は型を number ではなくリテラル型 1 に固定する TypeScript の構文
// （Java には無い。DaemonEvent 型の `v: 1` に合わせるため）。
function recordEvent(record: number, text: string) {
  return {
    v: 1 as const,
    id: record + 10,
    type: 'session_update' as const,
    data: {
      update: {
        sessionUpdate:
          record % 2 ? 'agent_message_chunk' : 'user_message_chunk',
        content: { type: 'text', text },
        _meta: {
          'qwen.session.recordId': `record-${record}`,
          qwenTranscript: { sourceRecordIds: [`record-${record}`] },
        },
      },
    },
  };
}

// 【補足】以下 4 つはブラウザ内で DOM を調べる計測ヘルパー。page.evaluate() に渡した関数は
// Node.js 側ではなくブラウザのページ内で実行され、戻り値だけが Node 側に返る。
// ariaOrdinal: レール上で aria-current が付いた（＝現在読んでいる）ターンの番号。無ければ null。
function ariaOrdinal(page: Page): Promise<number | null> {
  return page.evaluate(() => {
    const current = document.querySelector(
      '[data-global-turn-navigation] [aria-current]',
    );
    const ordinal = current?.getAttribute('data-turn-ordinal');
    return ordinal === null || ordinal === undefined ? null : Number(ordinal);
  });
}

// 【補足】inRangeCount: 「いま画面に見えている範囲」に含まれるとマークされた目盛りの数。
function inRangeCount(page: Page): Promise<number> {
  return page.evaluate(
    () =>
      document.querySelectorAll(
        '[data-global-turn-navigation] [data-in-current-range]',
      ).length,
  );
}

// 【補足】markerOffsetRatio: 現在位置の目盛りがレールの表示領域の上端から何割の位置にあるか
// （0 = 上端, 1 = 下端）。目盛りが中央に固定されず端まで動くことの確認に使う。
function markerOffsetRatio(page: Page): Promise<number | null> {
  return page.evaluate(() => {
    const viewport = document.querySelector<HTMLElement>(
      '[data-global-turn-navigation] div',
    );
    const current = document.querySelector<HTMLElement>(
      '[data-global-turn-navigation] [aria-current]',
    );
    if (!viewport || !current) return null;
    const rail = viewport.getBoundingClientRect();
    const tick = current.getBoundingClientRect();
    return (tick.top - rail.top) / rail.height;
  });
}

// 【補足】railScrollTop: レール自体のスクロール量。0 ならレールは一番上。
function railScrollTop(page: Page): Promise<number | null> {
  return page.evaluate(() => {
    const viewport = document.querySelector<HTMLElement>(
      '[data-global-turn-navigation] div',
    );
    return viewport ? viewport.scrollTop : null;
  });
}

// 【補足】会話履歴リストを全体の ratio（0 = 先頭, 1 = 末尾）の位置までスクロールさせる。
// ユーザーのホイール操作の代わりに scrollTop を直接書き換えて scroll イベントを起こす。
async function scrollTranscriptTo(page: Page, ratio: number) {
  await page.evaluate((value) => {
    const el = document.querySelector<HTMLElement>(
      '[data-web-shell-message-list]',
    );
    if (el) el.scrollTop = (el.scrollHeight - el.clientHeight) * value;
  }, ratio);
}

// 【補足】メインのテスト（@smoke タグ付き＝スモークテストとして優先的に実行される）。
// 手順:
// 1. 横幅 1600px で 80 レコードの会話を用意し、ターン一覧 API をモックする。
// 2. 末尾表示時にレール下端付近がハイライトされることを確認。
// 3. 上へスクロール → 古いターン、先頭 → ターン 0、下へ → 新しいターンへ追従することを確認。
// 4. 幅 860px に縮めるとレールが隠れ、戻すと復帰して位置が壊れていないことを確認。
// 5. 目盛りクリックでそのターンへジャンプできることを確認。
test('global turn navigation follows transcript scrolling @smoke', async ({
  page,
  baseURL,
}) => {
  await page.setViewportSize({ width: 1600, height: 900 });
  const live = Array.from({ length: TURNS * 2 }, (_, index) =>
    recordEvent(
      index,
      `${index % 2 ? 'ANSWER' : 'QUESTION'} ${index} ` +
        'lorem ipsum dolor sit amet '.repeat(30),
    ),
  );
  const sessionId = 'scroll-follow-global-nav';
  const scenario = createWebShellDaemonScenario({ sessionId, events: live });
  // 【補足】デーモンが「ターンナビゲーション」「トランスクリプトのページ分割」に対応していると
  // 申告させる。UI はこの capability（機能フラグ）を見てレールを表示するかを決める。
  scenario.capabilities.features.push(
    'session_turn_navigation',
    'session_transcript_pagination',
  );
  const daemon = await installMockDaemon(page, scenario, { baseURL });
  // 【補足】/turn-index だけ独自応答する追加ルート。Playwright では後から登録したルートが
  // 先に評価されるので、ここで処理しない要求は route.fallback() でモックデーモン側に回す。
  // start が無ければ「末尾 limit 件」を返し、UI が先頭側を要求したときは start から返す。
  await page.route(`${baseURL}/**`, async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('/turn-index')) {
      const limit = Number(url.searchParams.get('limit'));
      const start = Number(
        url.searchParams.get('start') ?? Math.max(0, TURNS - limit),
      );
      await route.fulfill({
        json: {
          v: 1,
          sessionId,
          snapshot: 'mock-snapshot',
          totalTurns: TURNS,
          start,
          turns: Array.from(
            { length: Math.min(limit, TURNS - start) },
            (_, index) => ({
              ordinal: start + index,
              turnId: `record-${2 * (start + index)}`,
              kind: 'prompt',
              label: `Turn ${start + index}`,
            }),
          ),
        },
      });
    } else {
      await route.fallback();
    }
  });
  await page.goto(`/session/${sessionId}`);
  await daemon.sse.waitForConnection(sessionId, { timeout: 30_000 });
  // 【補足】「過去イベントの再生（replay）が完了した」通知を送り、UI に履歴読み込み完了を伝える。
  await daemon.sendEvent(
    replayCompleteEvent({ sessionId, replayedCount: live.length }),
  );
  const rail = page.locator('[data-global-turn-navigation]');
  await expect(rail).toBeVisible();
  await expect(
    page.locator('[data-web-shell-message-row]').first(),
  ).toBeVisible();
  // 【補足】レールのスクロールバーが非表示（scrollbar-width: none）であることを確認。
  // expect.poll() は条件を満たすまで関数を繰り返し呼ぶ待機付きアサーション。
  await expect
    .poll(() =>
      rail
        .locator('div')
        .first()
        .evaluate((element) => getComputedStyle(element).scrollbarWidth),
    )
    .toBe('none');

  // The rail highlights the reading position without any click, sitting at
  // its own bottom edge while the transcript is at the live tail.
  //
  // 日本語
  // クリックしなくても、レールは現在の読書位置をハイライトする。トランスクリプトが
  // 最新の末尾（live tail）にあるときは、ハイライトはレール自身の下端に位置する。
  // 【補足】`!`（非 null アサーション）は「この値は null ではない」とコンパイラに伝える構文。
  await expect.poll(() => ariaOrdinal(page)).toBeGreaterThanOrEqual(TURNS - 6);
  const atBottom = (await ariaOrdinal(page))!;
  await expect.poll(() => inRangeCount(page)).toBeGreaterThan(0);
  await expect.poll(() => markerOffsetRatio(page)).toBeGreaterThan(0.85);
  await expect.poll(() => railScrollTop(page)).toBeGreaterThan(0);

  // Scrolling up moves the highlight to older turns.
  // 上にスクロールすると、ハイライトは古いターンへ移る。
  await scrollTranscriptTo(page, 0.3);
  await expect.poll(() => ariaOrdinal(page)).toBeLessThan(atBottom - 3);
  const inMiddle = (await ariaOrdinal(page))!;

  // The highlight reaches the first turn at the scroll top and rides to the
  // rail's top edge rather than being pinned to its middle.
  //
  // 日本語
  // スクロール最上部ではハイライトは最初のターンに達し、レールの中央に固定されたままでは
  // なく、レールの上端まで移動する。
  await scrollTranscriptTo(page, 0);
  await expect.poll(() => ariaOrdinal(page)).toBe(0);
  await expect.poll(() => markerOffsetRatio(page)).toBeLessThan(0.15);
  await expect.poll(() => railScrollTop(page)).toBe(0);

  // Scrolling back down moves it to newer turns again, and the rail
  // edge-scrolls down to keep the marker visible.
  //
  // 日本語
  // 再び下へスクロールするとハイライトは新しいターンへ戻り、レールも目盛りが見え続けるよう
  // 端に合わせて下へスクロールする（edge-scroll）。
  await scrollTranscriptTo(page, 0.9);
  await expect.poll(() => ariaOrdinal(page)).toBeGreaterThan(inMiddle + 3);
  await expect.poll(() => railScrollTop(page)).toBeGreaterThan(0);

  // The rail needs 56 px gutters beside a row of at least 440 px; at 860 px
  // the responsive row sits on its 440 px floor with 32 px gutters. Scrolling
  // there must not corrupt its window — widening brings the marker back.
  //
  // 日本語
  // レールを出すには、最小 440px のメッセージ行の両脇に 56px の余白（gutter）が必要。
  // 860px 幅ではレスポンシブな行は下限の 440px になり、余白は 32px しかない（＝レールは隠れる）。
  // その状態でスクロールしてもレールの表示窓（window）が壊れてはならず、幅を戻せば目盛りが復帰する。
  await page.setViewportSize({ width: 860, height: 900 });
  // The row width transitions over 320 ms; waiting for the 440 px floor keeps
  // the gutter check on the settled layout rather than a mid-transition frame.
  //
  // 日本語
  // 行幅は 320ms かけて CSS トランジションで変化する。440px の下限に達するまで待つことで、
  // 余白のチェックを遷移途中のフレームではなく落ち着いたレイアウトに対して行える。
  await expect
    .poll(
      () =>
        page.evaluate(() => {
          const railElement = document.querySelector(
            '[data-global-turn-navigation]',
          );
          const viewport = railElement?.closest('[data-history-viewport]');
          const row = viewport?.querySelector('[data-web-shell-message-row]');
          if (!viewport || !row) return false;
          const viewportRect = viewport.getBoundingClientRect();
          const rowRect = row.getBoundingClientRect();
          return (
            Math.abs(rowRect.width - 440) < 0.5 &&
            rowRect.left - viewportRect.left < 56 &&
            viewportRect.right - rowRect.right < 56
          );
        }),
      {
        message:
          'expected 860 px to keep the row on its 440 px floor with gutters under the 56 px rail threshold',
      },
    )
    .toBe(true);
  // 【補足】狭い幅ではレールが隠れ、現在位置（aria-current）も無くなることを確認してから幅を戻す。
  await expect(rail).toBeHidden();
  await scrollTranscriptTo(page, 0.5);
  await expect.poll(() => ariaOrdinal(page)).toBeNull();
  await page.setViewportSize({ width: 1600, height: 900 });
  await expect(rail).toBeVisible();
  await expect.poll(() => ariaOrdinal(page)).not.toBeNull();
  const ratio = await markerOffsetRatio(page);
  expect(ratio).toBeGreaterThanOrEqual(0);
  expect(ratio).toBeLessThanOrEqual(1);

  // A width change relayouts the virtualized transcript and re-follows the
  // tail, so keep asking for the upper reading position until the rail
  // reflects it. At the tail the rail would re-window away from tick 0
  // before the click lands.
  //
  // 日本語
  // 幅が変わると仮想化（virtualized: 見えている行だけ DOM に描画する方式）されたトランスクリプトが
  // 再レイアウトされ、末尾追従に戻ってしまう。そのため、レールが上側の読書位置を反映するまで
  // 上方向へのスクロール要求を繰り返す。末尾のままだと、クリックが届く前にレールの表示窓が
  // 目盛り 0 から離れた位置へ切り替わってしまう。
  await expect
    .poll(async () => {
      await scrollTranscriptTo(page, 0.2);
      return ariaOrdinal(page);
    })
    .toBeLessThan(TURNS / 2);

  // Clicking a tick still jumps, and the highlight lands on the jumped turn.
  // 目盛りをクリックすると従来どおりそのターンへジャンプし、ハイライトもジャンプ先のターンに移る。
  await rail
    .locator('div')
    .first()
    .evaluate((element) => {
      element.scrollTop = 0;
    });
  await rail.locator('[data-turn-ordinal="0"]').click();
  await expect(page.getByText('QUESTION 0').first()).toBeVisible();
  await expect
    .poll(() => ariaOrdinal(page), { timeout: 15_000 })
    .toBeLessThanOrEqual(3);
});
