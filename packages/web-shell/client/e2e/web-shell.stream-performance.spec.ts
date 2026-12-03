import { expect, test, type Page, type TestInfo } from '@playwright/test';
import type { DaemonEvent } from '@qwen-code/sdk/daemon';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  thoughtTextEvent,
  turnCompleteEvent,
  userTextEvent,
  type MockDaemonController,
  type WebShellDaemonScenario,
} from './utils/mockDaemon';

// 【補足】このファイルの役割: ストリーミング中の UI 応答性を測る性能（performance）計測用の E2E テスト。
// 大量の過去ログ（既定 5,000 ターン）を読み込んだセッションで、アシスタントの出力を細かく
// 連続送信（ストリーミング）しながら、同時に入力欄へタイプして「入力が詰まらないか」を測る。
// - 通常の E2E 実行ではスキップされ、WEB_SHELL_PERF=1 のときだけ動く
//   （packages/web-shell/package.json の `test:e2e:perf` スクリプトが --grep @perf で実行）。
// - 合否判定はせず、計測結果を JSON としてログ出力・添付する（性能比較用のベンチマーク）。
// - 計測指標: Long Task（50ms 超のメインスレッド占有）、フレーム間隔、遅い入力イベントの処理時間。
// - デーモンは ./utils/mockDaemon.ts、SSE の送出は ./utils/sseTransport.ts のブラウザ内ハーネスを使う。

// 【補足】ブラウザ内で収集する計測値（いずれもミリ秒の配列）。
// inputEvents: 16ms 以上かかった keydown/beforeinput/input イベントの所要時間
// longTasks: Long Task の所要時間
// frameGaps: requestAnimationFrame の連続フレーム間隔（60fps なら約 16.7ms）
interface BrowserPerformanceMetrics {
  inputEvents: number[];
  longTasks: number[];
  frameGaps: number[];
}

// 【補足】`declare global` で window オブジェクトに独自プロパティの型を追加する（TS の型拡張）。
// ブラウザ内スクリプトで計測値を window に置き、page.evaluate() で Node 側から読み出すため。
declare global {
  interface Window {
    __webShellPerformanceMetrics?: BrowserPerformanceMetrics;
  }
}

// 【補足】計測条件は環境変数で調整できる（`??` は左辺が null/undefined のときだけ既定値を使う演算子）。
// - WEB_SHELL_PERF_TURNS: 事前に読み込む過去ターン数（既定 5,000）
// - WEB_SHELL_PERF_CHUNKS: ストリーミングで送る断片の数（既定 400）
// - WEB_SHELL_PERF_INTERVAL_MS: 断片の送信間隔（既定 10ms）
// - WEB_SHELL_PERF_STREAM_KIND: 'thought' なら思考（thinking）テキスト、それ以外は通常の回答テキストを流す
const historyTurns = Number(process.env['WEB_SHELL_PERF_TURNS'] ?? 5_000);
const streamChunks = Number(process.env['WEB_SHELL_PERF_CHUNKS'] ?? 400);
const streamIntervalMs = Number(
  process.env['WEB_SHELL_PERF_INTERVAL_MS'] ?? 10,
);
const streamKind =
  process.env['WEB_SHELL_PERF_STREAM_KIND'] === 'thought'
    ? 'thought'
    : 'assistant';

// 【補足】ファイル全体のスキップ条件。重い計測なので CI の通常実行では走らせない。
test.skip(
  process.env['WEB_SHELL_PERF'] !== '1',
  'Set WEB_SHELL_PERF=1 to run the deterministic performance scenario.',
);

test('keeps the composer responsive during deterministic streaming @perf', async ({
  page,
}, testInfo) => {
  test.setTimeout(180_000);

  // 【補足】計測の流れ:
  // 1. ページ読み込み前に性能オブザーバーを仕込み、大量の履歴を持つシナリオでセッションを開く（replayMs = 再生時間）。
  // 2. プロンプトを 1 回送信し、モックデーモンに要求が届くのを待つ。
  // 3. 計測値をリセットし、「SSE で断片を一定間隔で流す」処理と「入力欄へ 20ms 間隔でタイプする」処理を
  //    Promise.all で同時に走らせる（ストリーミング中の入力応答性を見るため）。
  // 4. 最後の番兵（STREAM_COMPLETE_SENTINEL）が表示され、ストリーミング用の簡易表示が消えるのを待つ。
  // 5. 計測値を集計し、ログと JSON 添付で出力する。

  await installPerformanceObservers(page);
  const history = createHistory(historyTurns);
  const scenario = createWebShellDaemonScenario({ events: history });
  const daemon = await installScenario(page, scenario, testInfo);

  const replayStartedAt = Date.now();
  await gotoSession(page, scenario, daemon);
  const replayMs = Date.now() - replayStartedAt;

  await fillComposer(page, 'Start deterministic performance stream');
  const submit = page.locator('[data-web-shell-composer-submit]');
  await expect(submit).toBeEnabled();
  await submit.click();
  await expect.poll(() => daemon.promptRequests().length).toBe(1);

  await resetPerformanceMetrics(page);
  const expectedInput = 'input remains responsive while output is streaming';
  const streamStartedAt = Date.now();
  let nextEventId = history.length + 1;
  let typingMs = 0;
  const streamTextEvent =
    streamKind === 'thought' ? thoughtTextEvent : assistantTextEvent;
  // 【補足】送信するイベント列: 本文の断片 × streamChunks 件 + 完了の番兵テキスト + ターン完了イベント。
  // イベント ID は履歴の続き番号にする（SSE の再接続や重複排除で ID 順序が使われるため【推測】）。
  const streamEvents = Array.from({ length: streamChunks }, (_, index) => {
    const text = `${index}: ${'deterministic streaming text '.repeat(8)}\n`;
    return streamTextEvent(text, { id: nextEventId++ });
  });
  streamEvents.push(
    assistantTextEvent('STREAM_COMPLETE_SENTINEL', { id: nextEventId++ }),
    turnCompleteEvent('prompt-e2e', { id: nextEventId++ }),
  );

  const type = async () => {
    const editor = page.locator('[data-web-shell-composer-editor] .cm-content');
    await editor.click();
    const typingStartedAt = Date.now();
    await page.keyboard.type(expectedInput, { delay: 20 });
    typingMs = Date.now() - typingStartedAt;
    await expect(editor).toHaveText(expectedInput);
  };

  await Promise.all([
    streamInBrowser(page, streamEvents, streamIntervalMs),
    type(),
  ]);
  await expect(page.locator('[data-web-shell-message-list]')).toContainText(
    'STREAM_COMPLETE_SENTINEL',
  );
  // 【補足】ストリーミング中は Markdown をプレーンテキストで仮表示する部分があり、
  // ターン完了後にそれが無くなる（最終的な Markdown 描画に切り替わった）ことを確認する。
  await expect(
    page.locator('[data-markdown-streaming-plain-text="true"]'),
  ).toHaveCount(0);
  await page.waitForTimeout(100);

  // 【補足】集計結果。typingOverheadMs は「実際のタイプ所要時間 − 文字数 × 20ms（意図的な遅延）」で、
  // UI が重いほど大きくなる。frameGapOver34MsCount は 2 フレーム分（約 33ms）を超えた＝コマ落ちの回数。
  const metrics = await readPerformanceMetrics(page);
  const result = {
    historyTurns,
    streamKind,
    streamChunks,
    streamIntervalMs,
    replayMs,
    streamMs: Date.now() - streamStartedAt,
    typingMs,
    typingOverheadMs: typingMs - expectedInput.length * 20,
    longTaskCount: metrics.longTasks.length,
    longTaskTotalMs: sum(metrics.longTasks),
    longTaskMaxMs: max(metrics.longTasks),
    frameGapP95Ms: percentile(metrics.frameGaps, 0.95),
    frameGapMaxMs: max(metrics.frameGaps),
    frameGapOver34MsCount: metrics.frameGaps.filter((gap) => gap > 34).length,
    slowInputEventCount: metrics.inputEvents.length,
    slowInputEventP95Ms: percentile(metrics.inputEvents, 0.95),
    slowInputEventMaxMs: max(metrics.inputEvents),
  };

  console.log(`WEB_SHELL_STREAM_PERF ${JSON.stringify(result)}`);
  await testInfo.attach('web-shell-stream-performance.json', {
    body: JSON.stringify(result, null, 2),
    contentType: 'application/json',
  });
});

// 【補足】指定ターン数分の過去ログ（ユーザー発言 → アシスタント回答 → ターン完了）を生成する。
// 各イベントの id は 1 から連番になる（push 前の events.length を基準に +1/+2/+3）。
function createHistory(turns: number): DaemonEvent[] {
  const events: DaemonEvent[] = [];
  for (let turn = 0; turn < turns; turn += 1) {
    events.push(
      userTextEvent(`historical user message ${turn}`, {
        id: events.length + 1,
      }),
      assistantTextEvent(
        `historical assistant message ${turn} ${'content '.repeat(12)}`,
        { id: events.length + 2 },
      ),
      turnCompleteEvent(`historical-prompt-${turn}`, {
        id: events.length + 3,
      }),
    );
  }
  return events;
}

// 【補足】ページ読み込み前に実行されるスクリプト（addInitScript）でブラウザ内の計測を仕込む。
// 1. requestAnimationFrame を毎フレーム呼び続け、前フレームとの時間差を frameGaps に記録する。
// 2. PerformanceObserver で 'longtask'（Long Task）を監視して所要時間を記録する。
// 3. 'event' タイプ（Event Timing API）で 16ms 以上かかった入力系イベントを記録する。
// supportedEntryTypes で対応を確認するのは、ブラウザ（WebKit 等）によって未対応のエントリ種別があるため。
// `as PerformanceObserverInit` は durationThreshold が TS の型定義に無い場合に備えた型アサーション【推測】。
async function installPerformanceObservers(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const metrics: BrowserPerformanceMetrics = {
      inputEvents: [],
      longTasks: [],
      frameGaps: [],
    };
    window.__webShellPerformanceMetrics = metrics;
    let previousFrame: number | undefined;
    const sampleFrame = (timestamp: number) => {
      if (previousFrame !== undefined) {
        metrics.frameGaps.push(timestamp - previousFrame);
      }
      previousFrame = timestamp;
      requestAnimationFrame(sampleFrame);
    };
    requestAnimationFrame(sampleFrame);

    if (PerformanceObserver.supportedEntryTypes.includes('longtask')) {
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          metrics.longTasks.push(entry.duration);
        }
      }).observe({ type: 'longtask', buffered: true });
    }

    if (PerformanceObserver.supportedEntryTypes.includes('event')) {
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          if (
            entry.name === 'keydown' ||
            entry.name === 'beforeinput' ||
            entry.name === 'input'
          ) {
            metrics.inputEvents.push(entry.duration);
          }
        }
      }).observe({
        type: 'event',
        buffered: true,
        durationThreshold: 16,
      } as PerformanceObserverInit);
    }
  });
}

// 【補足】ページ読み込み・履歴再生中に溜まった計測値を捨て、ストリーミング区間だけを測れるようにする。
// 配列を作り直さず length = 0 で空にするのは、window 上の同じ配列オブジェクトをオブザーバーが参照し続けているため。
async function resetPerformanceMetrics(page: Page): Promise<void> {
  await page.evaluate(() => {
    const metrics = window.__webShellPerformanceMetrics;
    if (metrics) {
      metrics.inputEvents.length = 0;
      metrics.longTasks.length = 0;
      metrics.frameGaps.length = 0;
    }
  });
}

// 【補足】ブラウザ内の SSE ハーネス（./utils/sseTransport.ts が window.__webShellSseHarness として公開）を使い、
// イベントを SSE 形式の `data: <JSON>\n\n` フレームとして intervalMs 間隔で書き込む。
// Node 側から 1 件ずつ送ると Playwright の往復通信が間隔を乱すので、ループ全体をブラウザ内で回す【推測】。
async function streamInBrowser(
  page: Page,
  events: readonly DaemonEvent[],
  intervalMs: number,
): Promise<void> {
  await page.evaluate(
    async ({ events, intervalMs }) => {
      const harness = window.__webShellSseHarness;
      if (!harness) {
        throw new Error('SSE harness is not installed.');
      }
      for (const event of events) {
        harness.writeFrame(`data: ${JSON.stringify(event)}\n\n`);
        await new Promise((resolve) => window.setTimeout(resolve, intervalMs));
      }
    },
    { events, intervalMs },
  );
}

// 【補足】ブラウザ内の計測値を Node 側へ取り出す。structuredClone でただのデータとして複製して返す。
async function readPerformanceMetrics(
  page: Page,
): Promise<BrowserPerformanceMetrics> {
  return page.evaluate(() =>
    structuredClone(
      window.__webShellPerformanceMetrics ?? {
        inputEvents: [],
        longTasks: [],
        frameGaps: [],
      },
    ),
  );
}

async function installScenario(
  page: Page,
  scenario: WebShellDaemonScenario,
  testInfo: TestInfo,
): Promise<MockDaemonController> {
  return installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
}

// 【補足】セッション画面を開き、起動ゲート（[data-web-shell-gate]）が外れたルート要素の表示、SSE 接続、
// replay_complete 送信、読み込み表示の消滅、までを待つ。replayedCount には履歴のイベント数を渡す。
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

async function fillComposer(page: Page, text: string): Promise<void> {
  const editor = page.locator('[data-web-shell-composer-editor] .cm-content');
  await editor.click();
  await page.keyboard.type(text);
}

function sum(values: readonly number[]): number {
  return Math.round(values.reduce((total, value) => total + value, 0));
}

function max(values: readonly number[]): number {
  return Math.round(Math.max(0, ...values));
}

// 【補足】パーセンタイル（例: fraction=0.95 なら P95 = 小さい順で 95% 位置の値）を求める。
// 空配列なら 0 を返す。
function percentile(values: readonly number[], fraction: number): number {
  if (values.length === 0) {
    return 0;
  }
  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.ceil(sorted.length * fraction) - 1;
  return Math.round(sorted[index] ?? 0);
}
