import { expect, test, type Locator } from '@playwright/test';
import type { DaemonSessionStatsStatus } from '@qwen-code/sdk/daemon';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
} from './utils/mockDaemon';

// 【補足】このファイルの役割: セッションの「Token 消耗（token usage）」パネルを検証する
// Playwright の E2E テスト。パネルはデーモンの GET /session/:id/stats（DaemonSessionStatsStatus 型）
// の集計値を表示し、次の要素を持つ:
// - 総 Token（ヒーロー表示）と概要（入力 / 総出力 / 成功率 / 出力速度）
// - モデル別の内訳カード（色付きの割合バー、初回トークンまでの時間 TTFT、出力速度、キャッシュ率など）
// - 速度の時系列グラフ（Speed over time）と、エージェント別（By agent: メイン/サブエージェント）の内訳
// 文言・数値・色・コントラスト比・ツールチップ・キーボード操作・リサイズ・更新ボタンまで、
// 1 本のテストでまとめて確認している（長いので段階ごとに【補足】を付けた）。
// stats 応答は page.route() で固定値を返し、それ以外のデーモン API は ./utils/mockDaemon.ts で模擬する。

// 【補足】幅（デスクトップ 1200px / スマホ 390px）× 言語（英語 / 簡体字中国語）× テーマ（ライト / ダーク）
// の代表的な 6 通りで、同じ検証を繰り返す（パラメータ化テスト）。
for (const { width, language, theme } of [
  { width: 1200, language: 'en', theme: 'light' },
  { width: 1200, language: 'zh-CN', theme: 'light' },
  { width: 1200, language: 'en', theme: 'dark' },
  { width: 390, language: 'en', theme: 'light' },
  { width: 390, language: 'zh-CN', theme: 'light' },
  { width: 390, language: 'zh-CN', theme: 'dark' },
]) {
  test.describe(`token usage ${width}px ${language} ${theme}`, () => {
    // 【補足】スマホ幅のときだけタッチ操作を有効にする（tap() を使うため）。タイムゾーンを UTC に
    // 固定し、時刻表示が実行環境によって変わらないようにする。
    test.use({ hasTouch: width === 390, timezoneId: 'UTC' });
    test(`token usage disclosure ${width}px ${language} ${theme} @smoke`, async ({
      page,
    }, testInfo) => {
      await page.setViewportSize({ width, height: 960 });
      // 【補足】ページ内の現在時刻（Date.now()）を固定し、時系列グラフや相対時刻を決定的にする。
      await page.clock.setFixedTime(new Date('2026-10-20T11:49:29Z'));
      // 【補足】addInitScript はページのスクリプトより先に毎回実行されるコード。
      // 1. localStorage に言語・テーマを入れて、アプリ起動時から指定の表示にする。
      // 2. document.visibilityState を常に 'hidden' と返すよう上書きする。タブが非表示の間は
      //    stats の自動ポーリング（定期再取得）が止まるはずなので、テスト末尾で「取得回数が 1 回だけ」
      //    であることを確認でき、更新ボタンによる再取得だけを数えられる【推測】。
      await page.addInitScript(
        ({ language, theme }) => {
          localStorage.setItem('qwen-code-web-shell-language', language);
          localStorage.setItem('qwen-code-web-shell-theme', theme);
          Object.defineProperty(document, 'visibilityState', {
            configurable: true,
            get: () => 'hidden',
          });
        },
        { language, theme },
      );
      const scenario = createWebShellDaemonScenario();
      const daemon = await installMockDaemon(page, scenario, {
        baseURL: String(testInfo.project.use.baseURL),
      });
      // 【補足】モデル 1 件分の集計値（API 呼び出し回数・エラー数・合計レイテンシ、トークン内訳）を
      // 作るヘルパー。prompt = 入力トークン、candidates = 出力トークン、cached = キャッシュヒットした
      // 入力トークン、thoughts = 思考（reasoning）トークン（ここでは出力の半分と仮定）。
      const metrics = (
        prompt: number,
        candidates: number,
        cached: number,
        totalErrors = 0,
      ) => ({
        api: { totalRequests: 105, totalErrors, totalLatencyMs: 2404500 },
        tokens: {
          prompt,
          candidates,
          total: prompt + candidates,
          cached,
          thoughts: Math.floor(candidates / 2),
        },
      });
      // 【補足】2026-10-20 11:20 UTC から minute 分後のエポックミリ秒を返す（月は 0 始まりなので 9 = 10 月）。
      const at = (minute: number) =>
        Date.UTC(2026, 9, 20, 11, 20) + minute * 60_000;
      // Deterministic per-request timing: a wobble around `speed` tok/s.
      // リクエストごとの決定的な（毎回同じになる）計測値: `speed` tok/s を中心に揺らぐ値を作る。
      // 【補足】乱数ではなく index の剰余と sin で変化をつけ、グラフ描画を毎回同じにする。
      // 24 分間に count 件のサンプルを均等に並べ、出力トークン数 = 速度 ×（TTFT + 生成時間）で逆算する。
      const timeline = (count: number, speed: number, ttftMs: number) =>
        Array.from({ length: count }, (_, index) => {
          const generationMs = 2_000 + (index % 5) * 300;
          const sampleTtftMs = ttftMs + (index % 4) * 150;
          const rate = speed * (1 + 0.25 * Math.sin(index * 1.7));
          return {
            at: at((index * 24) / count),
            ttftMs: sampleTtftMs,
            generationMs,
            outputTokens: Math.round(
              (rate * (sampleTtftMs + generationMs)) / 1000,
            ),
          };
        });
      // 【補足】パネルに表示させる統計データ。5 モデル分を用意し、それぞれ役割がある:
      // - qwen3.8-flash: generation（平均の TTFT・速度）だけ持つ。最大シェア（71.3%）のモデル。
      // - qwen3.8-max-0902: timingSamples（時系列グラフ用）と failures（429 ×5、timeout ×2）を持つ。
      // - gpt-6.1-sol: timingSamples を持つ 2 本目のグラフ線。
      // - gpt-5.6-sol: 最小限のデータ。
      // - 長い名前のモデル: 名前が省略記号（…）で 1 行に収まるかのレイアウト確認用。
      // sources はメインエージェント以外（サブエージェントや自動メモリ処理）のトークン消費の内訳。
      // `: DaemonSessionStatsStatus` の型注釈により、SDK 側の型とずれたらコンパイルエラーになる。
      const stats: DaemonSessionStatsStatus = {
        v: 1,
        sessionId: scenario.sessionId,
        workspaceCwd: scenario.workspaceCwd,
        sessionStartTimeMs: 1000,
        durationMs: 42000,
        promptCount: 2,
        models: {
          'qwen3.8-flash': {
            ...metrics(14000000, 250000, 12320000),
            generation: {
              timedRequests: 4,
              totalTtftMs: 4800,
              totalGenerationDurationMs: 2000,
              totalThroughputOutputTokens: 898,
              totalTimedGenerationDurationMs: 2000,
              totalOutputSpeedTokens: 898,
              totalOutputSpeedDurationMs: 6800,
            },
          },
          'qwen3.8-max-0902': {
            ...metrics(3000000, 750000, 2700000, 7),
            timingSamples: timeline(24, 62, 1100),
            failures: {
              byKind: { '429': 5, timeout: 2 },
              recent: [9, 9.5, 10, 10.4, 11, 17, 19].map((minute, index) => ({
                at: at(minute),
                kind: index < 5 ? '429' : 'timeout',
              })),
            },
          },
          'gpt-6.1-sol': {
            ...metrics(500000, 100000, 490000),
            timingSamples: timeline(16, 148, 450),
          },
          'gpt-5.6-sol': metrics(300000, 100000, 294000),
          'bailian/kimi-k3-with-a-very-long-model-name-for-layout': metrics(
            900000,
            90000,
            720000,
          ),
        },
        tools: {
          totalCalls: 0,
          totalSuccess: 0,
          totalFail: 0,
          totalDurationMs: 0,
          byName: {},
        },
        files: { totalLinesAdded: 0, totalLinesRemoved: 0 },
        sources: [
          {
            id: 'invocation-extractor-one',
            type: 'general-purpose',
            name: 'Review tests e2e and docs',
            tokens: metrics(500000, 5000, 350000).tokens,
          },
          {
            id: 'invocation-extractor-two',
            type: 'managed-auto-memory-extractor',
            name: 'managed-auto-memory-extractor',
            tokens: metrics(250000, 2500, 200000).tokens,
          },
          {
            id: 'invocation-dreamer-one',
            type: 'managed-auto-memory-dreamer',
            name: 'managed-auto-memory-dreamer',
            tokens: metrics(100000, 1000, 80000).tokens,
          },
        ],
      };
      // 【補足】stats が何回取得されたかを数える。末尾で「初回 1 回」「更新ボタンで +1 回」を検証する。
      let reads = 0;
      await page.route('**/session/*/stats', (route) => {
        reads++;
        return route.fulfill({ json: stats });
      });
      await page.goto(`/session/${encodeURIComponent(scenario.sessionId)}`);
      const connection = await daemon.sse.waitForConnection(scenario.sessionId);
      await daemon.sendEvent(
        replayCompleteEvent({
          sessionId: connection.sessionId,
          replayedCount: 0,
        }),
      );
      // 【補足】以降、期待する文言は言語に応じて中国語/英語を切り替える。
      // まずヘッダーの「Session token usage」ボタンでパネルを開く。
      const zh = language === 'zh-CN';
      await page
        .getByRole('button', {
          name: zh ? '会话 Token 消耗' : 'Session token usage',
          exact: true,
        })
        .click();
      const hero = page.getByText(zh ? '总 Token' : 'Total tokens', {
        exact: true,
      });
      await expect(hero).toBeVisible();
      const panel = page.getByTestId('token-usage-panel');
      const overview = panel.locator('dl').first();
      await expect(overview.locator('dt')).toHaveText(
        zh
          ? ['输入', '总输出', '成功率', '输出速度']
          : ['Input', 'Total output', 'Success rate', 'Output speed'],
      );
      // 7 failures in 525 requests across the session.
      // セッション全体で 525 リクエスト中 7 件が失敗（105 リクエスト × 5 モデル = 525）。
      // 【補足】toHaveText は子要素のテキストを連結して比較するので、ラベル・値・説明が
      // 区切りなしで続いた文字列になる。
      await expect(overview.locator(':scope > div').nth(2)).toHaveText(
        zh
          ? '成功率98.7%525 次请求中 7 次失败'
          : 'Success rate98.7%7 of 525 requests failed',
      );
      // 【補足】モデル別シェアの積み上げバー: 5 モデルの区間がすべて異なる色であり、
      // その色が各モデルカード（data-color 属性付き）左端の色帯（::before 疑似要素）と同じ順・同じ色であること。
      const shares = panel.getByTestId('token-usage-model-shares');
      await expect(shares.locator('li')).toHaveCount(5);
      const segmentColors = await shares
        .getByRole('img')
        .locator(':scope > div')
        .evaluateAll((elements) =>
          elements.map((element) => getComputedStyle(element).backgroundColor),
        );
      expect(segmentColors).toHaveLength(5);
      expect(new Set(segmentColors).size).toBe(5);
      const cardColors = await panel
        .locator('[data-color]')
        .evaluateAll((elements) =>
          elements.map(
            (element) => getComputedStyle(element, '::before').backgroundColor,
          ),
        );
      expect(cardColors).toEqual(segmentColors);
      const model = panel.locator('[data-color]').filter({
        has: page.locator('[title="qwen3.8-flash"]'),
      });
      await expect(model).toContainText('71.3%');
      // 【補足】qwen3.8-flash カードの計測値グリッドの期待値（ラベルと値の組）。
      // 例: First token 1.2s = totalTtftMs 4800 / timedRequests 4、Avg latency 22.9s = 2404500ms / 105。
      const timing = zh
        ? [
            ['首 token', '1.2s'],
            ['输出速度', '132.1 tok/s'],
            ['生成', '500ms'],
            ['请求', '105'],
            ['成功率', '100%'],
            ['平均延迟', '22.9s'],
          ]
        : [
            ['First token', '1.2s'],
            ['Output speed', '132.1 tok/s'],
            ['Generation', '500ms'],
            ['Requests', '105'],
            ['Success rate', '100%'],
            ['Avg latency', '22.9s'],
          ];
      const timingText = timing.flat().join('');
      // 【補足】モデルカード全体のテキスト（連結形）を組み立てる。キャッシュ率 = cached / prompt
      // （例: 12.32M / 14M = 88.0%）。後半の更新ボタンのテストでも値を変えて再利用する。
      const modelText = (input: string, rate: string, share: string) =>
        `qwen3.8-flash${timingText}${zh ? '输入' : 'Input'}${zh ? `${input}（缓存率：${rate}%）` : `${input} (cache rate: ${rate}%)`}${zh ? '总输出' : 'Total output'}250K${share}%`;
      await expect(model).toHaveText(modelText('14M', '88.0', '71.3'));
      await expect(model.getByText('71.3%', { exact: true })).toBeVisible();
      await expect(model.locator('details, summary')).toHaveCount(0);
      const timingGrid = model.locator('dl').first();
      const tokenRow = model.locator('dl').nth(1);
      await expect(model.getByRole('button')).toHaveCount(0);
      await expect(timingGrid.locator('dt')).toHaveText(
        timing.map(([label]) => label),
      );
      await expect(timingGrid.locator('dd')).toHaveText(
        timing.map(([, value]) => value),
      );
      await expect(timingGrid).toHaveCSS('display', 'grid');
      // 【補足】計測値グリッドの各セルが 1 行（nowrap）で表示され、はみ出して切れている場合は
      // title 属性で全文をホバー表示できることを確認する。スマホ幅では値（DD）が切れてはならない。
      // リサイズ後にも再利用するため関数にしている。
      const checkTimingOverflow = async () => {
        for (const text of await timingGrid.locator('dt, dd').all()) {
          await expect(text).toBeVisible();
          await expect(text).toHaveCSS('white-space', 'nowrap');
          const { clipped, tagName } = await text.evaluate((element) => ({
            clipped: element.scrollWidth > element.clientWidth,
            tagName: element.tagName,
          }));
          if (width === 390 && tagName === 'DD') {
            expect(clipped).toBe(false);
          }
          if (clipped) {
            await expect(text).toHaveAttribute(
              'title',
              (await text.textContent())!,
            );
          }
        }
      };
      await checkTimingOverflow();
      // 【補足】timingSamples だけで generation を持たないモデルには TTFT/速度/生成の列が出ず、
      // リクエスト・成功率・平均レイテンシの 3 項目だけになることを確認する。
      const otherModel = panel
        .locator('[data-color]')
        .filter({ has: page.locator('[title="qwen3.8-max-0902"]') });
      const otherTiming = otherModel.locator('dl').first().locator('dt');
      await expect(otherTiming).toHaveText(
        zh
          ? ['请求', '成功率', '平均延迟']
          : ['Requests', 'Success rate', 'Avg latency'],
      );
      const timingPath = testInfo.outputPath('token-model-timing.png');
      await page.screenshot({ path: timingPath, animations: 'disabled' });
      await testInfo.attach('token-model-timing', {
        path: timingPath,
        contentType: 'image/png',
      });
      // 【補足】アクセシビリティ（WCAG）のコントラスト比を検査するヘルパー。手順:
      // 1. 対象要素の文字色（または枠線色）を取得する。
      // 2. 親要素をたどって、透明でない背景色を持つ最初の要素（surface）を見つける。
      // 3. 色文字列（oklch など任意の CSS 色表記）を canvas に 1px 塗って RGBA 値に正規化する。
      // 4. WCAG の相対輝度の式で両者の輝度を求め、(明るい方 + 0.05) / (暗い方 + 0.05) を計算する。
      // 通常の文字は 4.5 以上、UI 部品の枠線などは 3 以上が WCAG AA の基準。
      const checkContrast = async (
        target: Locator,
        property: 'color' | 'outlineColor',
        minimum = 3,
      ) => {
        const contrast = await target.evaluate((element, property) => {
          const context = document.createElement('canvas').getContext('2d')!;
          const rgba = (color: string) => {
            context.clearRect(0, 0, 1, 1);
            context.fillStyle = color;
            context.fillRect(0, 0, 1, 1);
            return Array.from(context.getImageData(0, 0, 1, 1).data);
          };
          let surface = element.parentElement;
          while (
            surface &&
            rgba(getComputedStyle(surface).backgroundColor)[3] === 0
          ) {
            surface = surface.parentElement;
          }
          if (!surface) throw new Error('Missing adjacent background');
          const luminance = (color: number[]) =>
            color.slice(0, 3).reduce((sum, channel, index) => {
              const value = channel / 255;
              const linear =
                value <= 0.04045
                  ? value / 12.92
                  : ((value + 0.055) / 1.055) ** 2.4;
              return sum + linear * [0.2126, 0.7152, 0.0722][index];
            }, 0);
          const foreground = luminance(
            rgba(getComputedStyle(element)[property]),
          );
          const background = luminance(
            rgba(getComputedStyle(surface).backgroundColor),
          );
          return (
            (Math.max(foreground, background) + 0.05) /
            (Math.min(foreground, background) + 0.05)
          );
        }, property);
        expect(contrast).toBeGreaterThanOrEqual(minimum);
      };
      for (const label of await timingGrid.locator('dt').all()) {
        await checkContrast(label, 'color', 4.5);
      }
      await checkContrast(hero, 'color', 4.5);
      for (const card of await panel.locator('[data-color]').all()) {
        await checkContrast(
          card.locator(':scope > :last-child').getByText(/^\d+\.\d+%$/),
          'color',
          4.5,
        );
      }
      for (const outcome of await panel.locator('[data-level]').all()) {
        await checkContrast(outcome, 'color', 4.5);
      }
      await expect(otherModel.locator('[data-level]')).toHaveAttribute(
        'data-level',
        'warning',
      );
      for (const label of await panel
        .locator('dl')
        .first()
        .locator('dt')
        .all()) {
        await checkContrast(label, 'color', 4.5);
      }
      // 【補足】長いモデル名は折り返さず「…」で省略され、高さが 1 行分に収まることを確認する。
      const longName = panel.locator(
        '[data-color] [title="bailian/kimi-k3-with-a-very-long-model-name-for-layout"]',
      );
      await expect(longName).toHaveCSS('white-space', 'nowrap');
      await expect(longName).toHaveCSS('text-overflow', 'ellipsis');
      expect(
        await longName.evaluate(
          (element) =>
            element.clientHeight <=
            parseFloat(getComputedStyle(element).lineHeight) + 1,
        ),
      ).toBe(true);

      // 【補足】入力と総出力の 2 項目の行（tokenRow）の検証: 2 項目目の前に「·」区切りが
      // ::before で入り、項目は 2 つだけ（キャッシュや思考トークンの値はここには出さず、
      // 後述のツールチップで表示する）。
      expect(
        await tokenRow
          .locator(':scope > div')
          .nth(1)
          .evaluate((node) => getComputedStyle(node, '::before').content),
      ).toContain('·');
      await expect(tokenRow).toHaveCSS('column-gap', 'normal');
      await expect(tokenRow).toHaveCSS('row-gap', 'normal');
      await expect(
        model.getByText(zh ? '输入' : 'Input', { exact: true }),
      ).toBeVisible();
      await expect(
        model.getByText(zh ? '总输出' : 'Total output', { exact: true }),
      ).toBeVisible();
      await expect(tokenRow.locator('dt')).toHaveCount(2);
      await expect(tokenRow.locator('dd').first()).toHaveText(
        zh ? '14M（缓存率：88.0%）' : '14M (cache rate: 88.0%)',
      );
      await expect(model).not.toContainText(zh ? '思考' : 'Reasoning');
      await expect(model).not.toContainText('12.32M');
      // 【補足】トークン行のツールチップ（詳細内訳）を検証するヘルパー。確認項目:
      // 1. 行自体は 1 行・省略記号付きで、tabindex=0 によりキーボードでフォーカスできる。
      // 2. マウスホバーでツールチップが開き、入力/キャッシュ/総出力/思考の 4 行が上から順に並ぶ。
      // 3. マウスを外すと閉じ、フォーカスで開き、Escape キーで閉じる（キーボード操作対応）。
      // 4. スマホ幅ではタップで開き、他の場所（hero）をタップすると閉じる（タッチ操作対応）。
      // values は 4 行の期待値（例: ['14M', '12.32M (88.0%)', '250K', '125K']）。
      const checkMetricTooltip = async (row: Locator, values: string[]) => {
        await expect(row).toHaveCSS('cursor', 'default');
        await expect(row).toHaveCSS('white-space', 'nowrap');
        await expect(row).toHaveCSS('text-overflow', 'ellipsis');
        await expect(row).toHaveAttribute('tabindex', '0');
        expect(
          await row.evaluate((element) => {
            const style = getComputedStyle(element);
            return element.clientHeight <= parseFloat(style.lineHeight) + 1;
          }),
        ).toBe(true);
        await row.hover();
        const popup = page.locator('[data-slot="tooltip-content"]');
        await expect(popup).toHaveAttribute('data-state', /open$/);
        await expect(popup).toHaveCSS('opacity', '1');
        const items = popup.locator(':scope > dl > div');
        await expect(items).toHaveCount(4);
        expect(await items.locator('dt').allTextContents()).toEqual(
          zh
            ? ['输入', '缓存', '总输出', '思考']
            : ['Input', 'Cache', 'Total output', 'Reasoning'],
        );
        expect(await items.locator('dd').allTextContents()).toEqual(values);
        const positions = await items.evaluateAll((elements) =>
          elements.map((element) => element.getBoundingClientRect().top),
        );
        expect(
          positions.every(
            (y, index) => index === 0 || y > positions[index - 1],
          ),
        ).toBe(true);
        await page.mouse.move(0, 0);
        await expect(page.locator('[data-slot="tooltip-content"]')).toHaveCount(
          0,
        );
        await row.focus();
        await expect(popup).toHaveAttribute('data-state', /open$/);
        await row.press('Escape');
        await expect(page.locator('[data-slot="tooltip-content"]')).toHaveCount(
          0,
        );
        await row.blur();
        if (width === 390) {
          await row.tap();
          await expect(popup).toHaveAttribute('data-state', /open$/);
          await expect(popup).toHaveCSS('opacity', '1');
          const metricPath = testInfo.outputPath(
            `token-metrics-touch-${values[0]}.png`,
          );
          await page.screenshot({ path: metricPath, animations: 'disabled' });
          await expect(popup).toHaveAttribute('data-state', /open$/);
          await testInfo.attach('Complete metric rows after touch', {
            path: metricPath,
            contentType: 'image/png',
          });
          await hero.tap();
          await expect(
            page.locator('[data-slot="tooltip-content"]'),
          ).toHaveCount(0);
        }
      };
      await checkMetricTooltip(tokenRow, [
        '14M',
        zh ? '12.32M（88.0%）' : '12.32M (88.0%)',
        '250K',
        '125K',
      ]);
      // 【補足】カード内の割合バー（role="img"、aria-label がシェア）のツールチップを検証する。
      // 一度ツールチップを開いた直後に別のバーへ移ると、遅延なしで即座に開く
      // （Radix Tooltip の data-state="instant-open"）ことも確認する。
      const modelShareLabel = zh ? 'Token 占比：71.3%' : 'Token share: 71.3%';
      const modelTrack = model.getByRole('img', { name: modelShareLabel });
      await modelTrack.hover();
      await expect(page.getByRole('tooltip')).toHaveText(modelShareLabel);
      const otherTrack = otherModel.getByRole('img');
      await otherTrack.hover();
      const otherShareLabel = (await otherTrack.getAttribute('aria-label'))!;
      await expect(
        page.getByRole('tooltip', { name: otherShareLabel, exact: true }),
      ).toHaveText(otherShareLabel);
      await expect(otherTrack).toHaveAttribute('data-state', 'instant-open');
      await page.mouse.move(0, 0);
      await expect(page.locator('[data-slot="tooltip-content"]')).toHaveCount(
        0,
      );
      await modelTrack.focus();
      await expect(page.getByRole('tooltip')).toHaveText(modelShareLabel);
      await modelTrack.press('Escape');
      await expect(page.locator('[data-slot="tooltip-content"]')).toHaveCount(
        0,
      );
      await modelTrack.blur();
      // 【補足】スマホではバーをタップしてツールチップを開き、そのツールチップが pointer-events: none
      // （タップを横取りしない）なので、続けて下の tokenRow をタップできることを確認する。
      if (width === 390) {
        await modelTrack.tap();
        const popup = page.locator('[data-slot="tooltip-content"]');
        await expect(popup).toHaveCSS('opacity', '1');
        await expect(page.getByRole('tooltip')).toHaveText(modelShareLabel);
        await expect(popup).toHaveCSS('pointer-events', 'none');
        await tokenRow.tap();
        await expect(popup.locator(':scope > dl > div > dt')).toHaveText(
          zh
            ? ['输入', '缓存', '总输出', '思考']
            : ['Input', 'Cache', 'Total output', 'Reasoning'],
        );
        await hero.tap();
        await expect(page.locator('[data-slot="tooltip-content"]')).toHaveCount(
          0,
        );
      }

      // 【補足】速度の時系列グラフ（Speed over time）の検証:
      // - 点（circle）は timingSamples の合計 24 + 16 = 40 個。
      // - モデルごとの線（data-share-color 付き path）は 2 本で、色はそれぞれのモデルカードの色帯と一致。
      // - それ以外の path（目盛り線など）は 7 本。
      // - 点をホバー/タップすると、モデル名と tok/s を含むツールチップが出る。
      // - 「First token」ボタンで指標を切り替えると、単位が「seconds」になる。
      const trend = panel.getByTestId('token-usage-trend');
      await expect(
        trend.getByText(zh ? '速度趋势' : 'Speed over time', { exact: true }),
      ).toBeVisible();
      await expect(trend.locator('svg circle')).toHaveCount(40);
      await expect(trend.locator('svg path[data-share-color]')).toHaveCount(2);
      await expect(
        trend.locator('svg > path:not([data-share-color])'),
      ).toHaveCount(7);
      const trendColors = await trend
        .locator('svg path[data-share-color]')
        .evaluateAll((paths) =>
          paths.map((path) => getComputedStyle(path).stroke),
        );
      const cardStrip = async (name: string) =>
        panel
          .locator('[data-color]')
          .filter({ has: page.locator(`[title="${name}"]`) })
          .evaluate(
            (element) => getComputedStyle(element, '::before').backgroundColor,
          );
      expect(trendColors).toEqual([
        await cardStrip('qwen3.8-max-0902'),
        await cardStrip('gpt-6.1-sol'),
      ]);
      const firstDot = trend.locator('svg circle').first();
      if (width === 390) await firstDot.tap({ force: true });
      else await firstDot.hover({ force: true });
      const trendTip = trend.getByRole('tooltip');
      await expect(trendTip).toBeVisible();
      await expect(trendTip).toContainText('qwen3.8-max-0902');
      await expect(trendTip).toContainText('tok/s');
      const trendPath = testInfo.outputPath('token-usage-trend.png');
      await trend.screenshot({ path: trendPath, animations: 'disabled' });
      await testInfo.attach('token-usage-trend', {
        path: trendPath,
        contentType: 'image/png',
      });
      await page.mouse.move(0, 0);
      await trend
        .getByRole('button', { name: zh ? '首 token' : 'First token' })
        .click();
      await expect(trend.getByText(zh ? '秒' : 'seconds')).toBeVisible();
      const maxCard = panel
        .locator('[data-color]')
        .filter({ has: page.locator('[title="qwen3.8-max-0902"]') });
      await expect(
        maxCard.getByTestId('token-usage-speed-spread'),
      ).toContainText('tok/s');
      // The card spread sits outside the chart, so it needs its own colors.
      // カード内の速度分布（spread）表示はグラフの外にあるので、独自に色を指定する必要がある。
      // 【補足】基準線が透明でないこと、文字色がグラフ注記と同じで、カード本文の色とは異なることを確認する。
      const spread = maxCard.getByTestId('token-usage-speed-spread');
      const spreadColors = await spread.evaluate((element) => {
        const track = element.firstElementChild!;
        return {
          baseline: getComputedStyle(track, '::before').backgroundColor,
          text: getComputedStyle(element.lastElementChild!).color,
          card: getComputedStyle(element.parentElement!).color,
        };
      });
      expect(spreadColors.baseline).not.toBe('rgba(0, 0, 0, 0)');
      expect(spreadColors.text).toBe(
        await trend
          .locator('p')
          .evaluate((note) => getComputedStyle(note).color),
      );
      expect(spreadColors.text).not.toBe(spreadColors.card);
      await expect(maxCard).toContainText(
        zh ? '失败：429 ×5 · timeout ×2' : 'Failed: 429 ×5 · timeout ×2',
      );

      // 【補足】「By agent」（エージェント別）セクションの検証。<details> 要素の summary を
      // クリックして展開し、次を確認する:
      // - メインエージェントの行が先頭にあり、全体の 95.7% を占める
      //   （全モデル合計 - sources 合計で求めた値。入力 17.85M、総出力 1.28M）。
      // - sources の 3 件がカードとして並び、ネストした <details> は無い。
      // - data-color="4"（5 色目）のカードが 1 件だけ（色の割り当てが重複しない）。
      const subagents = panel
        .locator('details')
        .filter({
          has: page.locator('summary h3', {
            hasText: zh ? '按agent' : 'By agent',
          }),
        })
        .first();
      await subagents.locator(':scope > summary').click();
      await expect(subagents.locator('[data-source-id]')).toHaveCount(3);
      await expect(subagents.locator('details')).toHaveCount(0);
      const mainAgent = subagents.locator('[data-main-agent]');
      await expect(
        mainAgent.getByText(zh ? '主Agent' : 'Main Agent', { exact: true }),
      ).toBeVisible();
      expect(
        await mainAgent.evaluate(
          (element) => element.parentElement?.firstElementChild === element,
        ),
      ).toBe(true);
      await expect(mainAgent).toContainText('95.7%');
      await expect(mainAgent.locator('dd').first()).toHaveText(
        zh ? '17.85M（缓存率：89.0%）' : '17.85M (cache rate: 89.0%)',
      );
      await expect(mainAgent.locator('dd').last()).toHaveText('1.28M');
      await checkMetricTooltip(mainAgent.locator('dl'), [
        '17.85M',
        zh ? '15.89M（89.0%）' : '15.89M (89.0%)',
        '1.28M',
        '640.8K',
      ]);
      await expect(panel.locator('[data-color="4"]')).toHaveCount(1);
      await expect(
        panel.getByText(zh ? '输入' : 'Input', { exact: true }).first(),
      ).toBeVisible();
      await expect(
        panel
          .locator('dd span')
          .filter({ hasText: zh ? '缓存' : 'Cache' })
          .first(),
      ).toBeVisible();
      const path = testInfo.outputPath(
        `token-usage-${width}-${language}-${theme}.png`,
      );
      await page.screenshot({ path, fullPage: true, animations: 'disabled' });
      await testInfo.attach('Token usage overview (simulated daemon)', {
        path,
        contentType: 'image/png',
      });
      // 【補足】パネル内の主要な文字のフォントサイズ 9 種類をまとめて取得する。
      // ドッキング表示・リサイズ後・全画面表示でサイズが変わらない（レイアウトが崩れない）ことの比較に使う。
      const readFonts = () =>
        Promise.all([
          model
            .getByText('qwen3.8-flash', { exact: true })
            .evaluate((element) => getComputedStyle(element).fontSize),
          model
            .getByText('71.3%', { exact: true })
            .evaluate((element) => getComputedStyle(element).fontSize),
          tokenRow.evaluate((element) => getComputedStyle(element).fontSize),
          timingGrid
            .locator('dt')
            .first()
            .evaluate((element) => getComputedStyle(element).fontSize),
          timingGrid
            .locator('dd')
            .first()
            .evaluate((element) => getComputedStyle(element).fontSize),
          hero
            .locator('..')
            .evaluate((element) => getComputedStyle(element).fontSize),
          panel
            .locator('dl')
            .first()
            .locator('strong')
            .first()
            .evaluate((element) => getComputedStyle(element).fontSize),
          mainAgent
            .getByText('95.7%', { exact: true })
            .evaluate((element) => getComputedStyle(element).fontSize),
          panel
            .locator('dl')
            .first()
            .locator('dd span')
            .first()
            .evaluate((element) => getComputedStyle(element).fontSize),
        ]);
      const dockedFonts = await readFonts();
      expect(dockedFonts).toEqual([
        '15px',
        '14px',
        '12px',
        '11px',
        '13px',
        '28px',
        '24px',
        '12px',
        '12px',
      ]);
      // 【補足】デスクトップ幅のみ: パネルの境界（role="separator" のリサイズハンドル）をマウスで
      // ドラッグし、最小幅 → 広げた幅 → 元の幅と変えても、フォントサイズとはみ出し処理が保たれることを確認。
      // aria-valuenow/min/max は現在幅/最小幅/最大幅を示す ARIA 属性。パネルは右側にあるので、
      // 左へドラッグするほど幅が広がる（currentWidth - targetWidth だけ移動）。
      if (width === 1200) {
        const resize = page.locator(
          '[role="separator"][aria-orientation="vertical"][aria-valuenow]',
        );
        const initialWidth = Number(await resize.getAttribute('aria-valuenow'));
        const minWidth = Number(await resize.getAttribute('aria-valuemin'));
        const maxWidth = Number(await resize.getAttribute('aria-valuemax'));
        for (const targetWidth of [
          minWidth,
          Math.min(maxWidth, initialWidth + 120),
          initialWidth,
        ]) {
          const currentWidth = Number(
            await resize.getAttribute('aria-valuenow'),
          );
          const box = (await resize.boundingBox())!;
          await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
          await page.mouse.down();
          await page.mouse.move(
            box.x + box.width / 2 + currentWidth - targetWidth,
            box.y + box.height / 2,
            { steps: 5 },
          );
          await page.mouse.up();
          await expect(resize).toHaveAttribute(
            'aria-valuenow',
            String(targetWidth),
          );
          expect(await readFonts()).toEqual(dockedFonts);
          await checkTimingOverflow();
          if (targetWidth === minWidth) {
            const alignment = await panel
              .getByRole('button', {
                name: zh ? '刷新' : 'Refresh',
                exact: true,
              })
              .evaluate((button) => {
                const meta = button.parentElement!.getBoundingClientRect();
                const header = button.parentElement!.parentElement!;
                const value = header.firstElementChild!.getBoundingClientRect();
                const stacked = meta.top >= value.bottom;
                return {
                  right: Math.abs(
                    meta.right - header.getBoundingClientRect().right,
                  ),
                  // At the minimum width the meta drops below the value or
                  // stays beside it, and on the zh-CN header the two states
                  // are a few pixels apart: host font metrics decide which one
                  // wins. Overlap is what this check guards, not the outcome.
                  //
                  // 日本語
                  // 最小幅では、メタ情報（更新ボタンなど）が値の下に回り込むか横に並んだままになる。
                  // zh-CN のヘッダーでは両状態の差が数ピクセルしかなく、どちらになるかは実行環境の
                  // フォントのメトリクス次第。このチェックが守るのは「重ならないこと」で、どちらの結果かではない。
                  overlap: !stacked && meta.left < value.right - 1,
                  fits: header.scrollWidth <= header.clientWidth + 1,
                };
              });
            // Wrap itself is not pinned: whether the meta still fits beside
            // the value at minimum width depends on CJK glyph widths, which
            // differ across runner images (the hz ARM64 pool keeps them on
            // one line). The invariants are right alignment, no overlap, and no
            // overflow.
            //
            // 日本語
            // 折り返すかどうか自体は固定しない。最小幅でメタ情報が値の横に収まるかは CJK（中日韓）文字の
            // 字幅に依存し、CI ランナーのイメージごとに異なる（hz の ARM64 プールでは 1 行に収まる）。
            // 不変条件は「右揃え」「重ならない」「はみ出さない」の 3 つ。
            expect(alignment.right).toBeLessThanOrEqual(1);
            expect(alignment.overlap).toBe(false);
            expect(alignment.fits).toBe(true);
          }
        }
        await page
          .getByRole('button', {
            name: zh ? '全屏' : 'Fullscreen',
            exact: true,
          })
          .click();
        expect(await readFonts()).toEqual(dockedFonts);
        // Wide cards leave enough space to detect lost right alignment.
        // カードが広いと余白が十分にできるので、右揃えが崩れたことを検出できる。
        // 【補足】全画面表示に切り替えた後、サブエージェント種別（General-purpose）のラベルが
        // カード右端に揃っていること、トークン行がはみ出さずツールチップが機能することを確認する。
        const wideType = subagents
          .locator('[data-source-id]')
          .first()
          .getByText(zh ? '通用' : 'General-purpose', { exact: true });
        await expect
          .poll(() =>
            wideType.evaluate((type) => type.parentElement!.clientWidth),
          )
          .toBeGreaterThan(width / 2);
        expect(
          await wideType.evaluate((type) =>
            Math.abs(
              type.getBoundingClientRect().right -
                type.parentElement!.getBoundingClientRect().right,
            ),
          ),
        ).toBeLessThanOrEqual(1);
        const wideMetrics = tokenRow;
        await expect(wideMetrics).toHaveAttribute('tabindex', '0');
        expect(
          await wideMetrics.evaluate(
            (element) => element.scrollWidth <= element.clientWidth,
          ),
        ).toBe(true);
        await checkMetricTooltip(wideMetrics, [
          '14M',
          zh ? '12.32M（88.0%）' : '12.32M (88.0%)',
          '250K',
          '125K',
        ]);
        const referencePath = testInfo.outputPath(
          `token-usage-reference-${language}-${theme}.png`,
        );
        await panel
          .locator('section')
          .filter({ has: page.locator('[data-color]') })
          .screenshot({ path: referencePath, animations: 'disabled' });
        await testInfo.attach(
          'Reference-style model ranking (simulated daemon)',
          { path: referencePath, contentType: 'image/png' },
        );
        await page
          .getByRole('button', {
            name: zh ? '退出全屏' : 'Exit fullscreen',
            exact: true,
          })
          .click();
      }
      // 【補足】サブエージェント（sources）カードの詳細検証:
      // - 1 件目は入力 500K・シェア 2.5%・キャッシュ率 70.0%。キャッシュの実数（350K）は
      //   カードには出さず、ツールチップでだけ表示する。
      // - 名前の右に種別ラベルが同じ行で並び、右端に揃う。
      // - 名前と種別が同じ（managed-auto-memory-extractor）の場合は名前を 1 回だけ表示する。
      const cards = subagents.locator('[data-source-id]');
      await expect(cards).toHaveCount(3);
      await expect(cards.first()).toBeVisible();
      await expect(cards.first()).toContainText('500K');
      await expect(
        cards.first().getByText('2.5%', { exact: true }),
      ).toBeVisible();
      await expect(cards.first()).not.toContainText('350K');
      await expect(cards.first().locator('dt')).toHaveCount(2);
      const sourceHeader = cards.first().locator(':scope > div').first();
      const sourceName = sourceHeader.getByText('Review tests e2e and docs', {
        exact: true,
      });
      const sourceType = sourceHeader.getByText(
        zh ? '通用' : 'General-purpose',
        { exact: true },
      );
      await checkContrast(sourceType, 'color', 4.5);
      await expect(sourceType).toHaveAttribute(
        'title',
        zh ? '通用' : 'General-purpose',
      );
      const nameBox = await sourceName.boundingBox();
      const typeBox = await sourceType.boundingBox();
      expect(typeBox!.x).toBeGreaterThanOrEqual(nameBox!.x + nameBox!.width);
      expect(Math.abs(typeBox!.y - nameBox!.y)).toBeLessThan(2);
      const headerBox = (await sourceHeader.boundingBox())!;
      expect(
        Math.abs(typeBox!.x + typeBox!.width - headerBox.x - headerBox.width),
      ).toBeLessThanOrEqual(1);
      await expect(cards.first().locator('dd').first()).toHaveText(
        zh ? '500K（缓存率：70.0%）' : '500K (cache rate: 70.0%)',
      );
      await checkMetricTooltip(cards.first().locator('dl'), [
        '500K',
        zh ? '350K（70.0%）' : '350K (70.0%)',
        '5K',
        '2.5K',
      ]);
      const sourceShareLabel = zh ? 'Token 占比：2.5%' : 'Token share: 2.5%';
      await cards.first().getByRole('img', { name: sourceShareLabel }).hover();
      await expect(page.getByRole('tooltip')).toHaveText(sourceShareLabel);
      await page.mouse.move(0, 0);
      await expect(page.locator('[data-slot="tooltip-content"]')).toHaveCount(
        0,
      );
      await expect(cards.first()).not.toContainText(zh ? '思考' : 'Reasoning');
      await expect(
        cards.first().getByText('Review tests e2e and docs', { exact: true }),
      ).toHaveCount(1);
      await expect(cards.first()).toContainText(zh ? '输入' : 'Input');
      await expect(cards.first()).toContainText(zh ? '缓存率' : 'cache rate');
      const matchingSource = cards.nth(1);
      await expect(
        matchingSource.getByText('managed-auto-memory-extractor', {
          exact: true,
        }),
      ).toHaveCount(1);
      await expect(matchingSource).toHaveText(
        `managed-auto-memory-extractor${zh ? '输入250K（缓存率：80.0%）总输出' : 'Input250K (cache rate: 80.0%)Total output'}2.5K1.3%`,
      );
      const headings = await panel
        .getByRole('heading', { level: 3 })
        .evaluateAll((elements) =>
          elements.map((element) => {
            const style = getComputedStyle(element);
            return [style.fontSize, style.fontWeight, style.color];
          }),
        );
      for (const heading of await panel
        .getByRole('heading', { level: 3 })
        .all()) {
        await checkContrast(heading, 'color', 4.5);
      }
      // Speed over time, By model, By agent and Tools.
      // 見出しは「速度の推移」「モデル別」「エージェント別」「ツール」の 4 つ。
      // 【補足】4 つの h3 見出しのサイズ・太さ・色がすべて同じ（スタイルの統一）であることを確認する。
      expect(headings).toHaveLength(4);
      for (const heading of headings.slice(1)) {
        expect(heading).toEqual(headings[0]);
      }
      const refresh = panel.getByRole('button', {
        name: zh ? '刷新' : 'Refresh',
        exact: true,
      });
      // 【補足】キーボード操作時のフォーカスリング検証。一度 Tab を押してブラウザを
      // 「キーボード操作モード」にしてから各要素へフォーカスし、:focus-visible が効いて
      // アウトラインが表示され、その色が背景に対しコントラスト比 3 以上あることを確認する。
      // index > 1（ツールチップを持つ要素）は Escape で開いたツールチップを閉じてから次へ進む。
      await page.keyboard.press('Tab');
      for (const [index, target] of [
        subagents.locator(':scope > summary'),
        refresh,
        modelTrack,
        tokenRow,
      ].entries()) {
        await target.focus();
        expect(
          await target.evaluate(
            (element) =>
              element.matches(':focus-visible') &&
              getComputedStyle(element).outlineStyle !== 'none',
          ),
        ).toBe(true);
        await checkContrast(target, 'outlineColor');
        if (index > 1) await target.press('Escape');
        await target.blur();
      }
      expect(await page.evaluate(() => document.visibilityState)).toBe(
        'hidden',
      );
      // 【補足】更新ボタンの検証:
      // 1. ここまでの取得は初回の 1 回だけ（非表示タブなので自動ポーリングは起きていない）。
      // 2. 応答データ（stats オブジェクト）を書き換えて入力トークンを 15M に増やす。
      //    route ハンドラーは同じオブジェクトを参照しているので、次の応答に反映される。
      // 3. Refresh をクリックすると再取得が 1 回走り、表示（キャッシュ率 82.1%、シェア 72.7%、
      //    総 Token 20.99M）が更新される。
      // 4. 最後にパネル全体が横にはみ出していないことを確認する。
      expect(reads).toBe(1);
      const oldTokens = stats.models['qwen3.8-flash']!.tokens;
      stats.models['qwen3.8-flash']!.tokens = {
        ...oldTokens,
        prompt: 15000000,
        total: 15250000,
      };
      const before = reads;
      await refresh.click();
      await expect.poll(() => reads).toBe(before + 1);
      await expect(model).toHaveText(modelText('15M', '82.1', '72.7'));
      await expect(hero.locator('..')).toContainText('20.99M');
      const expandedPath = testInfo.outputPath(
        `token-usage-expanded-${width}-${language}-${theme}.png`,
      );
      await page.screenshot({
        path: expandedPath,
        fullPage: true,
        animations: 'disabled',
      });
      await testInfo.attach('Expanded token details (simulated daemon)', {
        path: expandedPath,
        contentType: 'image/png',
      });
      expect(
        await panel.evaluate(
          (element) => element.scrollWidth <= element.clientWidth + 1,
        ),
      ).toBe(true);
    });
  });
}
