// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  DaemonSessionActions,
  DaemonSessionStatsStatus,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { I18nProvider } from '../../i18n';
import { TokenUsagePanel } from './TokenUsagePanel';

// 【補足】このファイルの役割: TokenUsagePanel.tsx（Web Shell の成果物パネル内「トークン使用量」表示。
// ArtifactPanel.tsx から描画される）の DOM テスト。jsdom 上に React ルートを作って実際に描画し、
// テキストや data-* 属性で表示内容を検証する。主な検証対象:
//   - daemon の sessionActions.getStats() で統計スナップショットを取得し、2 秒間隔でポーリング（polling）する
//   - 総トークン・入力/出力・成功率のヒーロー表示、モデル別カード、モデル別シェア、
//     Agent 別（Main Agent + サブエージェント）、ツール別一覧
//   - 合計値の正規化（tokenUsageTotals.ts の inputTokens / totalTokens / outputTokens）
//   - エラー時のリトライ、一時的な通信エラーの無視、セッション不一致時の非表示
//   - 速度推移グラフ（TokenUsageTrend.tsx）とモデルカードの速度分布
// 【補足】IS_REACT_ACT_ENVIRONMENT を true にすると、React が act() の外での状態更新を警告するテスト環境として動く。
// `(globalThis as {...})` は型定義に無いプロパティへ代入するための型アサーション（実行時チェックは無い）。
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

// 【補足】描画したルートとコンテナを記録し、afterEach で必ずアンマウント・DOM から削除する（テスト間の汚染防止）。
// vi.useRealTimers() は、偽タイマー（vi.useFakeTimers）を使ったテストの後に実時間のタイマーへ戻すため。
const mounted: Array<{ root: Root; container: HTMLElement }> = [];

afterEach(() => {
  for (const { root, container } of mounted) {
    act(() => root.unmount());
    container.remove();
  }
  mounted.length = 0;
  vi.useRealTimers();
});

// 【補足】テスト共通の統計スナップショット（DaemonSessionStatsStatus）を毎回新しく生成するフィクスチャ。
// 各テストが中身を書き換えても他のテストへ影響しないよう、関数で都度オブジェクトを作る。
// 内容: モデル 2 つ（qwen-plus::hybrid = 1.2M トークン・4 リクエスト中 1 失敗、qwen-max::auto = 150K・1 リクエスト）、
// ツール 2 つ（edit / read）、サブエージェント（sources）2 つ（agent-1 = 300K、agent-2 = 150K）。
// セッション合計は 1.35M で、Main Agent 分は 1.35M − 450K = 900K になる。
function statsFixture(): DaemonSessionStatsStatus {
  return {
    v: 1,
    sessionId: 's-1',
    workspaceCwd: '/ws',
    sessionStartTimeMs: 1_000,
    durationMs: 60_000,
    promptCount: 3,
    models: {
      'qwen-plus::hybrid': {
        api: { totalRequests: 4, totalErrors: 1, totalLatencyMs: 3_200 },
        tokens: {
          prompt: 900_000,
          candidates: 300_000,
          total: 1_200_000,
          cached: 300_000,
          thoughts: 30_000,
        },
      },
      'qwen-max::auto': {
        api: { totalRequests: 1, totalErrors: 0, totalLatencyMs: 1_200 },
        tokens: {
          prompt: 100_000,
          candidates: 50_000,
          total: 150_000,
          cached: 0,
          thoughts: 10_000,
        },
      },
    },
    tools: {
      totalCalls: 10,
      totalSuccess: 9,
      totalFail: 1,
      totalDurationMs: 5_000,
      byName: {
        edit: {
          count: 7,
          success: 7,
          fail: 0,
          durationMs: 2_800,
          decisions: { accept: 5, reject: 0, modify: 1, auto_accept: 1 },
        },
        read: {
          count: 3,
          success: 2,
          fail: 1,
          durationMs: 900,
          decisions: { accept: 1, reject: 1, modify: 0, auto_accept: 1 },
        },
      },
    },
    files: { totalLinesAdded: 120, totalLinesRemoved: 30 },
    sources: [
      {
        id: 'agent-1',
        type: 'general-purpose',
        name: 'echoer',
        tokens: {
          prompt: 200_000,
          candidates: 100_000,
          total: 300_000,
          cached: 80_000,
          thoughts: 15_000,
        },
      },
      {
        id: 'agent-2',
        type: 'code-reviewer',
        name: 'review the diff',
        tokens: {
          prompt: 100_000,
          candidates: 50_000,
          total: 150_000,
          cached: 20_000,
          thoughts: 5_000,
        },
      },
    ],
  };
}

// 【補足】TokenUsagePanel を I18nProvider（多言語化コンテキスト）で包んで描画するヘルパー。
// getStats を渡さなければ sessionActions は undefined になる（「利用不可」表示の検証用）。
// `as unknown as DaemonSessionActions` は getStats だけを持つ部分モックを完全な型として扱うための二段キャスト
// （TypeScript では互換性の無い型への直接キャストが禁止されるため、一度 unknown を経由する）。
// sessionId を渡すと、取得したスナップショットの sessionId と一致するかをパネルが検査する。
function renderPanel(
  getStats?: ReturnType<typeof vi.fn>,
  language: 'en' | 'zh-CN' = 'en',
  sessionId?: string,
): HTMLElement {
  const sessionActions = getStats
    ? ({ getStats } as unknown as DaemonSessionActions)
    : undefined;
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mounted.push({ root, container });
  act(() => {
    root.render(
      <I18nProvider language={language}>
        <TokenUsagePanel
          sessionActions={sessionActions}
          sessionId={sessionId}
        />
      </I18nProvider>,
    );
  });
  return container;
}

// 【補足】モデルカードから [ラベル(dt), 値(dd)] の組の配列を取り出すヘルパー。
// `:scope >` は「この要素の直下の子」を表す CSS セレクタ。
function modelStats(card: Element): Array<[string, string]> {
  // The first <dl> in a model card is its always-visible API timing grid.
  // モデルカード内の最初の <dl> は、常に表示される API タイミングの表（グリッド）である。
  return Array.from(
    card.querySelectorAll(':scope > dl:first-of-type > div'),
  ).map((row) => [
    row.querySelector('dt')?.textContent ?? '',
    row.querySelector('dd')?.textContent ?? '',
  ]);
}

describe('TokenUsagePanel', () => {
  // 【補足】英語・中国語の両方で、ヒーロー部（最上部の集計）が完全に描画されることの検証。
  //   - getStats が初回に 1 回呼ばれる
  //   - 総トークン 1.35M はモデルごとの total（1.2M + 150K）の合計
  //   - 概要 <dl> の項目が 入力 / 総出力 / 成功率 の順で、キャッシュ率・思考トークン・失敗件数の補足文も正しい
  //     （出力 350K = (1.2M − 900K) + (150K − 100K)、成功率は 5 リクエスト中 1 失敗で 80.0%）
  // `await act(async () => {})` は、getStats の Promise 解決とそれに伴う再描画を待つための定型句。
  // `as const` は配列をリテラル型の読み取り専用タプルにし、language を 'en' | 'zh-CN' 型に絞る。
  it.each(['en', 'zh-CN'] as const)(
    'renders complete hero metrics in %s',
    async (language) => {
      const getStats = vi.fn().mockResolvedValue(statsFixture());
      const container = renderPanel(getStats, language);
      await act(async () => {});
      const zh = language === 'zh-CN';
      expect(getStats).toHaveBeenCalledTimes(1);
      // Hero grand total uses the provider-reported total across models.
      // ヒーローの総計は、プロバイダーが報告したモデル横断の total を使う。
      expect(container.textContent).toContain(
        zh ? '1.35M总 Token' : '1.35MTotal tokens',
      );
      expect(
        Array.from(container.querySelector('dl')!.querySelectorAll('dt')).map(
          (node) => node.textContent,
        ),
      ).toEqual(
        zh
          ? ['输入', '总输出', '成功率']
          : ['Input', 'Total output', 'Success rate'],
      );
      // Model cards sorted by total tokens desc.
      // モデルカードは総トークン数の降順に並ぶ。
      expect(container.textContent).toContain('qwen-plus::hybrid');
      expect(container.textContent).toContain('qwen-max::auto');
      expect(container.querySelector('dl')?.textContent).toBe(
        zh
          ? '输入1M缓存：300K（30.0%）总输出350K思考：40K成功率80.0%5 次请求中 1 次失败'
          : 'Input1MCache: 300K (30.0%)Total output350KReasoning: 40KSuccess rate80.0%1 of 5 requests failed',
      );
    },
  );

  // 【補足】モデルの順序を逆にした入力で、次を検証する:
  //   - 色（data-color）は初回出現順（入力の並び）で割り当てられ、トークン量の順位とは独立
  //     （逆順なので qwen-max が色 0、qwen-plus が色 1）
  //   - カードは折りたたみ（details/summary）やボタン無しで、統計とトークン明細が直接見える
  //   - 平均レイテンシ（3200ms / 4 = 800ms）、成功率、入力のキャッシュ率、シェア（1.2M / 1.35M = 88.9%）
  //   - モデル別シェアの凡例（li）と積み上げバー（role="img" の子 div）の色がカードと一致する
  it('shows model shares, metadata and token details without disclosure', async () => {
    const stats = statsFixture();
    stats.models = Object.fromEntries(Object.entries(stats.models).reverse());
    const container = renderPanel(vi.fn().mockResolvedValue(stats));
    await act(async () => {});
    const models = container.querySelectorAll('[data-color]');
    expect(models).toHaveLength(2);
    // Colors follow first use, not the token ranking.
    // 色はトークン量の順位ではなく、初回出現順に従う。
    expect(models[0]?.getAttribute('data-color')).toBe('1');
    expect(models[1]?.getAttribute('data-color')).toBe('0');
    expect(models[0]?.textContent).toMatch(/^qwen-plus::hybrid/);
    expect(models[1]?.textContent).toMatch(/^qwen-max::auto/);
    expect(models[0]?.querySelector('details, summary')).toBeNull();
    expect(container.querySelector('[data-color] button')).toBeNull();
    expect(Array.from(models).map(modelStats)).toEqual([
      [
        ['Requests', '4'],
        ['Success rate', '75.0%'],
        ['Avg latency', '800ms'],
      ],
      [
        ['Requests', '1'],
        ['Success rate', '100%'],
        ['Avg latency', '1.2s'],
      ],
    ]);
    expect(models[0]?.textContent).toBe(
      'qwen-plus::hybridRequests4Success rate75.0%Avg latency800msInput900K (cache rate: 33.3%)Total output300K88.9%',
    );
    expect(models[1]?.textContent).toBe(
      'qwen-max::autoRequests1Success rate100%Avg latency1.2sInput100K (cache rate: 0.0%)Total output50K11.1%',
    );
    const shares = container.querySelector(
      '[data-testid="token-usage-model-shares"]',
    )!;
    expect(
      Array.from(shares.querySelectorAll('li')).map((item) => [
        item.getAttribute('data-share-color'),
        item.textContent,
      ]),
    ).toEqual([
      ['1', 'qwen-plus::hybrid88.9%'],
      ['0', 'qwen-max::auto11.1%'],
    ]);
    expect(
      Array.from(shares.querySelectorAll('[role="img"] > div')).map((segment) =>
        segment.getAttribute('data-share-color'),
      ),
    ).toEqual(['1', '0']);
  });

  // 【補足】total を報告しない旧 daemon（legacy: total=0）のモデルが混ざっても、正規化後の合計で並べることの検証。
  // legacy の正規化合計 = 入力 + candidates + 思考。入力は prompt が 0 なら cached を使う（inputTokens）。
  // どちらのケースも legacy は 200 + 30 + 10 = 240 で reported（120）より大きく先頭になり、シェアは 240 / 360 = 66.7%。
  // タイトルの `$prompt` などは、各ケースのオブジェクトのプロパティ値を埋め込む vitest の書式。
  it.each([
    { prompt: 200, cached: 100 },
    { prompt: 0, cached: 200 },
  ])(
    'sorts models by normalized total with legacy input $prompt/cache $cached',
    async ({ prompt, cached }) => {
      const stats = statsFixture();
      stats.models = {
        reported: {
          api: { totalRequests: 1, totalErrors: 0, totalLatencyMs: 100 },
          tokens: {
            prompt: 100,
            candidates: 20,
            total: 120,
            cached: 0,
            thoughts: 5,
          },
        },
        legacy: {
          api: { totalRequests: 1, totalErrors: 0, totalLatencyMs: 100 },
          tokens: { prompt, candidates: 30, total: 0, cached, thoughts: 10 },
        },
      };
      const container = renderPanel(vi.fn().mockResolvedValue(stats));
      await act(async () => {});
      const models = container.querySelectorAll('[data-color]');
      expect(
        Array.from(models).map((model) =>
          model.querySelector('[title]')?.getAttribute('title'),
        ),
      ).toEqual(['legacy', 'reported']);
      expect(models[0]?.lastElementChild?.textContent).toBe('66.7%');
      expect(container.querySelector('dl')?.textContent).toBe(
        `Input300Cache: ${cached} (${((cached / 300) * 100).toFixed(1)}%)Total output60Reasoning: 15Success rate100%All 2 requests succeeded`,
      );
    },
  );

  // 【補足】サブエージェント（sources）は種類ごとにまとめず、呼び出し（id）単位の個別カードにし、
  // 正規化後の合計で降順に並べることの検証。invocation-two は total=0（legacy）なので
  // 100 + 30 + 10 = 140 と計算され、total=130 の invocation-one より上に来る（出力は 140 − 100 = 40）。
  // ヘッダーには名前（echoer）と、ローカライズされたエージェント種別（General-purpose）の 2 要素が出る。
  // `stats.sources![0]!` の `!` は「null/undefined ではない」とコンパイラに伝える非 null アサーション。
  it('keeps individual sources sorted by normalized totals without grouping', async () => {
    const stats = statsFixture();
    stats.sources = [
      {
        ...stats.sources![0]!,
        id: 'invocation-one',
        tokens: {
          prompt: 100,
          cached: 80,
          candidates: 30,
          thoughts: 10,
          total: 130,
        },
      },
      {
        ...stats.sources![0]!,
        id: 'invocation-two',
        tokens: {
          prompt: 100,
          cached: 80,
          candidates: 30,
          thoughts: 10,
          total: 0,
        },
      },
    ];
    const container = renderPanel(vi.fn().mockResolvedValue(stats));
    await act(async () => {});
    const cards = container.querySelectorAll('[data-source-id]');
    expect(cards).toHaveLength(2);
    expect(cards[0]?.getAttribute('data-source-id')).toBe('invocation-two');
    expect(cards[1]?.getAttribute('data-source-id')).toBe('invocation-one');
    expect(Array.from(cards).map((card) => card.getAttribute('title'))).toEqual(
      ['invocation-two', 'invocation-one'],
    );
    expect(cards[0]?.firstElementChild?.children).toHaveLength(2);
    expect(cards[0]?.firstElementChild?.children[0]?.textContent).toBe(
      'echoer',
    );
    expect(cards[0]?.firstElementChild?.children[1]?.textContent).toBe(
      'General-purpose',
    );
    expect(cards[0]?.textContent).toContain('Input100');
    expect(cards[0]?.textContent).toContain('Total output40');
    expect(cards[0]?.textContent).toContain('Input100 (cache rate: 80.0%)');
  });

  // 【補足】Agent 別セクションの先頭が Main Agent（data-main-agent 付き、data-source-id 無し）であり、
  // その値が「セッション合計 − 全サブエージェント」の残りであることの検証。
  // 入力 1M − 300K = 700K、キャッシュ 300K − 100K = 200K（28.6%）、合計 1.35M − 450K = 900K → 出力 200K、シェア 66.7%。
  it('puts Main Agent first with the remaining session usage', async () => {
    const container = renderPanel(vi.fn().mockResolvedValue(statsFixture()));
    await act(async () => {});
    const main = container.querySelector('[data-main-agent]');
    expect(main?.parentElement?.firstElementChild).toBe(main);
    expect(main?.getAttribute('data-source-id')).toBeNull();
    expect(main?.textContent).toContain('Main Agent');
    expect(main?.textContent).toContain('Input700K (cache rate: 28.6%)');
    expect(main?.textContent).toContain('Total output200K');
    expect(main?.lastElementChild?.lastElementChild?.textContent).toBe('66.7%');
  });

  // 【補足】サブエージェントが 0 件（sources が空配列）でも Agent 別セクションは表示され、
  // Main Agent がセッション全体（100.0%）を持つことの検証（中国語 UI）。
  // sources 自体が無い（旧 daemon）場合にセクションを出さないことは別のテストで確認している。
  it('shows only Main Agent when there are no subagent calls', async () => {
    const stats = statsFixture();
    stats.sources = [];
    const container = renderPanel(vi.fn().mockResolvedValue(stats), 'zh-CN');
    await act(async () => {});
    const main = container.querySelector('[data-main-agent]');
    expect(container.textContent).toContain('按agent');
    expect(main?.textContent).toContain('主Agent');
    expect(main?.textContent).toContain('输入1M（缓存率：30.0%）');
    expect(main?.textContent).toContain('总输出350K');
    expect(main?.lastElementChild?.lastElementChild?.textContent).toBe(
      '100.0%',
    );
    expect(container.querySelectorAll('[data-source-id]')).toHaveLength(0);
  });

  // 【補足】Main Agent の残量を求める前に、各サブエージェントの値を個別に正規化することの検証。
  // legacy（total=0）の source は 10 + 5 + 2 = 17、reported の source は 15 として差し引く。
  // モデル合計は max(160, 100 + 50) = 160 → 残り 160 − 17 − 15 = 128、入力 100 − 10 − 10 = 80、
  // キャッシュ 40 − 4 − 2 = 34（34 / 80 = 42.5%）、出力 128 − 80 = 48、シェア 128 / 160 = 80.0%。
  it('normalizes each legacy source before deriving Main Agent', async () => {
    const stats = statsFixture();
    stats.models = {
      model: {
        api: { totalRequests: 3, totalErrors: 0, totalLatencyMs: 300 },
        tokens: {
          prompt: 100,
          candidates: 50,
          total: 160,
          cached: 40,
          thoughts: 10,
        },
      },
    };
    stats.sources = [
      {
        ...stats.sources![0]!,
        id: 'legacy',
        tokens: { prompt: 10, candidates: 5, total: 0, cached: 4, thoughts: 2 },
      },
      {
        ...stats.sources![1]!,
        id: 'reported',
        tokens: {
          prompt: 10,
          candidates: 5,
          total: 15,
          cached: 2,
          thoughts: 1,
        },
      },
    ];
    const container = renderPanel(vi.fn().mockResolvedValue(stats));
    await act(async () => {});
    const main = container.querySelector('[data-main-agent]');
    expect(main?.textContent).toContain('Input80 (cache rate: 42.5%)');
    expect(main?.textContent).toContain('Total output48');
    expect(main?.lastElementChild?.lastElementChild?.textContent).toBe('80.0%');
  });

  // 【補足】Main Agent の詳細ツールチップ（明細の dl にフォーカスすると開く）の値が上限で抑えられ、
  // ラベルが各言語で正しいことの検証。残りは 入力 100 − 80 = 20、合計 120 − 90 = 30、
  // キャッシュ 80 − 10 = 70 → 入力 20 を超えないよう 20 に制限（100.0%）、出力 30 − 20 = 10、
  // 思考 15 − 1 = 14 → 出力 10 を超えないよう 10 に制限。モデルカードの統計表のローカライズも併せて確認する。
  // ツールチップは Radix の Portal で container の外（ポータル用ルート）に描画されるため、document から探す。
  it.each(['en', 'zh-CN'] as const)(
    'bounds and labels Main Agent details in %s',
    async (language) => {
      const stats = statsFixture();
      stats.models = {
        model: {
          api: { totalRequests: 1, totalErrors: 0, totalLatencyMs: 100 },
          tokens: {
            prompt: 100,
            candidates: 20,
            total: 120,
            cached: 80,
            thoughts: 15,
          },
        },
      };
      stats.sources = [
        {
          ...stats.sources![0]!,
          tokens: {
            prompt: 80,
            candidates: 10,
            total: 90,
            cached: 10,
            thoughts: 1,
          },
        },
      ];
      const container = renderPanel(vi.fn().mockResolvedValue(stats), language);
      await act(async () => {});
      expect(modelStats(container.querySelector('[data-color]')!)).toEqual(
        language === 'zh-CN'
          ? [
              ['请求', '1'],
              ['成功率', '100%'],
              ['平均延迟', '100ms'],
            ]
          : [
              ['Requests', '1'],
              ['Success rate', '100%'],
              ['Avg latency', '100ms'],
            ],
      );
      const main = container.querySelector('[data-main-agent]')!;
      await act(async () => main.querySelector<HTMLElement>('dl')!.focus());
      expect(
        Array.from(
          document
            .querySelector('[data-slot="tooltip-content"]')!
            .querySelectorAll(':scope > dl > div'),
        ).map((row) => [
          row.querySelector('dt')?.textContent,
          row.querySelector('dd')?.textContent,
        ]),
      ).toEqual(
        language === 'zh-CN'
          ? [
              ['输入', '20'],
              ['缓存', '20（100.0%）'],
              ['总输出', '10'],
              ['思考', '10'],
            ]
          : [
              ['Input', '20'],
              ['Cache', '20 (100.0%)'],
              ['Total output', '10'],
              ['Reasoning', '10'],
            ],
      );
    },
  );

  // 【補足】Main Agent の残量計算で、正規化と 0 下限（floor）が効くことの検証
  // （ツールチップの 入力 / キャッシュ / 出力 / 思考 の値）。
  //   - cached-only source: prompt=0 の source は入力を cached=12 とみなす。残り 入力 100 − 12 = 88、
  //     合計 160 − 20 = 140 → 出力 52、キャッシュ 40 − 12 = 28（31.8%）、思考 10 − 1 = 9
  //   - over-reported: source が入力・キャッシュ・思考をモデル以上に報告しても、残りは負にならず 0 で止まる
  //     （合計は 200 − 160 = 40 → 出力 40）
  it.each([
    {
      name: 'cached-only source',
      model: {
        prompt: 100,
        candidates: 50,
        total: 160,
        cached: 40,
        thoughts: 10,
      },
      source: { prompt: 0, candidates: 5, total: 20, cached: 12, thoughts: 1 },
      values: ['88', '28 (31.8%)', '52', '9'],
    },
    {
      name: 'over-reported input, cache and reasoning',
      model: {
        prompt: 100,
        candidates: 100,
        total: 200,
        cached: 20,
        thoughts: 10,
      },
      source: {
        prompt: 150,
        candidates: 5,
        total: 160,
        cached: 60,
        thoughts: 15,
      },
      values: ['0', '0 (0.0%)', '40', '0'],
    },
  ])(
    'normalizes and floors Main Agent for $name',
    async ({ model, source, values }) => {
      const stats = statsFixture();
      stats.models = {
        model: { ...stats.models['qwen-plus::hybrid']!, tokens: model },
      };
      stats.sources = [{ ...stats.sources![0]!, tokens: source }];
      const container = renderPanel(vi.fn().mockResolvedValue(stats));
      await act(async () => {});
      const main = container.querySelector('[data-main-agent]')!;
      await act(async () => main.querySelector<HTMLElement>('dl')!.focus());
      expect(
        Array.from(
          document.querySelectorAll(
            '[data-slot="tooltip-content"] > dl > div > dd',
          ),
        ).map((node) => node.textContent),
      ).toEqual(values);
    },
  );

  // 【補足】サブエージェントの合計がセッション合計と同じ（factor=1）か 2 倍（factor=2）でも、
  // Main Agent が 0 に留まり NaN・Infinity・負号（-）を表示しないことの検証。
  // factor=2 ではサブエージェント側のシェアは 200.0% とそのまま表示され、Main Agent のツールチップは全項目 0 になる。
  it.each([1, 2])(
    'keeps Main Agent at zero when sources account for %s times the session',
    async (factor) => {
      const stats = statsFixture();
      stats.models = {
        model: {
          api: { totalRequests: 1, totalErrors: 0, totalLatencyMs: 100 },
          tokens: {
            prompt: 100,
            candidates: 20,
            total: 120,
            cached: 50,
            thoughts: 10,
          },
        },
      };
      stats.sources = [
        {
          ...stats.sources![0]!,
          tokens: {
            prompt: factor === 1 ? 100 : 50,
            candidates: 20 * factor,
            total: 120 * factor,
            cached: factor === 1 ? 50 : 0,
            thoughts: factor === 1 ? 10 : 0,
          },
        },
      ];
      const container = renderPanel(vi.fn().mockResolvedValue(stats));
      await act(async () => {});
      const main = container.querySelector('[data-main-agent]');
      expect(main?.parentElement?.firstElementChild).toBe(main);
      expect(main?.textContent).toContain('Input0 (cache rate: 0.0%)');
      expect(main?.textContent).toContain('Total output0');
      expect(main?.lastElementChild?.lastElementChild?.textContent).toBe(
        '0.0%',
      );
      expect(main?.textContent).not.toMatch(/NaN|Infinity|-/);
      if (factor === 2) {
        expect(
          container
            .querySelector('[data-source-id] [role="img"]')
            ?.getAttribute('aria-label'),
        ).toBe('Token share: 200.0%');
        await act(async () => main!.querySelector<HTMLElement>('dl')!.focus());
        expect(
          Array.from(
            document
              .querySelector('[data-slot="tooltip-content"]')!
              .querySelectorAll(':scope > dl > div > dd'),
          ).map((node) => node.textContent),
        ).toEqual(['0', '0 (0.0%)', '0', '0']);
      }
    },
  );

  // 【補足】サブエージェントのシェアの分母が「Main Agent を除いた残り」ではなくセッション全体の合計であることの検証
  // （300K / 1.35M = 22.2%、150K / 1.35M = 11.1%）。カードには " Token" という単位文字列を出さない。
  it('uses the full session total for subagent shares', async () => {
    const container = renderPanel(vi.fn().mockResolvedValue(statsFixture()));
    await act(async () => {});
    const first = container.querySelector('[data-source-id="agent-1"]');
    const second = container.querySelector('[data-source-id="agent-2"]');
    expect(first?.lastElementChild?.lastElementChild?.textContent).toBe(
      '22.2%',
    );
    expect(second?.lastElementChild?.lastElementChild?.textContent).toBe(
      '11.1%',
    );
    expect(first?.textContent).not.toContain(' Token');
  });

  // 【補足】名前と種別が同じ（自動メモリ系の管理エージェント）場合はヘッダーに 1 回だけ表示し、
  // カードは 入力（キャッシュ率付き）と 総出力 の 2 項目だけのコンパクト表示（思考は出さない）であることの検証。
  // `[...].entries()` は [インデックス, 値] の組を返すイテレータ。
  it('shows matching subagent name and type once with compact metrics', async () => {
    const stats = statsFixture();
    stats.sources = [
      'managed-auto-memory-extractor',
      'managed-auto-memory-dreamer',
    ].map((type, index) => ({
      ...stats.sources![0]!,
      type,
      name: type,
      id: `memory-${index}`,
    }));
    const container = renderPanel(vi.fn().mockResolvedValue(stats), 'zh-CN');
    await act(async () => {});
    for (const [index, type] of [
      'managed-auto-memory-extractor',
      'managed-auto-memory-dreamer',
    ].entries()) {
      const card = container.querySelector(
        `[data-source-id="memory-${index}"]`,
      );
      const header = card?.firstElementChild;
      expect(header?.children).toHaveLength(1);
      expect(header?.children[0]?.textContent).toBe(type);
      expect(card?.textContent).toBe(
        `${type}输入200K（缓存率：40.0%）总输出100K22.2%`,
      );
      expect(card?.querySelectorAll('dt')).toHaveLength(2);
      expect(card?.textContent).not.toContain('思考');
      expect(card?.textContent).toContain('输入200K');
      expect(card?.textContent).toContain('总输出100K');
      expect(card?.textContent).toContain('输入200K（缓存率：40.0%）');
      expect(card?.querySelectorAll('dt')[0]?.textContent).toBe('输入');
      expect(card?.querySelectorAll('dt')[1]?.textContent).toBe('总输出');
      expect(card?.querySelectorAll('dd')[0]?.textContent).toBe(
        '200K（缓存率：40.0%）',
      );
    }
  });

  // 【補足】名前と種別の重複判定は「ローカライズ後の種別名」と比べることの検証。
  // 英語では種別 general-purpose の表示名が名前と（大文字小文字を無視して）同じなので 1 つだけ、
  // 中国語では「通用」になり名前と異なるので両方を表示する。
  it.each(['en', 'zh-CN'] as const)(
    'deduplicates localized agent names in %s',
    async (language) => {
      const stats = statsFixture();
      stats.sources = [
        {
          ...stats.sources![0]!,
          name: 'general-purpose',
          type: 'general-purpose',
        },
      ];
      const container = renderPanel(vi.fn().mockResolvedValue(stats), language);
      await act(async () => {});
      const header =
        container.querySelector('[data-source-id]')!.firstElementChild!;
      expect(
        Array.from(header.children).map((node) => node.textContent),
      ).toEqual(
        language === 'zh-CN'
          ? ['general-purpose', '通用']
          : ['general-purpose'],
      );
    },
  );

  // 【補足】リクエストはあるがトークンがすべて 0 のとき、シェアやキャッシュ率が 0 除算で NaN / Infinity にならず
  // 0.0% と表示されることの検証（モデルカードとサブエージェントカードの両方）。
  it('uses zero shares and cache rates when API requests have no tokens', async () => {
    const stats = statsFixture();
    for (const model of Object.values(stats.models)) {
      model.tokens = {
        prompt: 0,
        cached: 0,
        candidates: 0,
        thoughts: 0,
        total: 0,
      };
    }
    stats.sources = stats.sources?.map((source) => ({
      ...source,
      tokens: { prompt: 0, cached: 0, candidates: 0, thoughts: 0, total: 0 },
    }));
    const container = renderPanel(vi.fn().mockResolvedValue(stats));
    await act(async () => {});
    const summary = container
      .querySelector('[data-color] [title="qwen-plus::hybrid"]')
      ?.closest('[data-color]');
    expect(summary?.textContent).toContain('0.0%');
    expect(summary?.textContent).not.toContain(' Token');
    expect(summary?.textContent).toContain('Input0 (cache rate: 0.0%)');
    expect(container.innerHTML).not.toMatch(/NaN|Infinity/);
    const source = container.querySelector('[data-source-id]');
    expect(source?.querySelectorAll('dt')).toHaveLength(2);
    expect(source?.textContent).not.toContain('Reasoning');
    expect(source?.textContent).toContain('Input0 (cache rate: 0.0%)');
    expect(source?.lastElementChild?.lastElementChild?.textContent).toBe(
      '0.0%',
    );
  });

  // 【補足】ストリーミングのタイミング情報（generation）があるモデルでは、平均レイテンシに加えて
  // 「最初のトークンまで（TTFT: First token）」と「生成（Generation）」を分けて表示することの検証。
  //   - qwen-plus: TTFT 4800 / 4 = 1.2s、生成 2000 / 4 = 500ms、出力速度 170 トークン / 6.8 秒 = 25.0 tok/s
  //   - qwen-max: トークンも生成時間も 0 なので出力速度と生成は省き、First token だけを出す
  // 最後に、ツールチップが勝手に開いていないことも確認する。
  it('splits timed model latency into first token and generation', async () => {
    const stats = statsFixture();
    stats.models['qwen-plus::hybrid'].generation = {
      timedRequests: 4,
      totalTtftMs: 4_800,
      totalGenerationDurationMs: 2_000,
      totalThroughputOutputTokens: 170,
      totalTimedGenerationDurationMs: 2_000,
      totalOutputSpeedTokens: 170,
      totalOutputSpeedDurationMs: 6_800,
    };
    stats.models['qwen-max::auto'].generation = {
      timedRequests: 1,
      totalTtftMs: 900,
      totalGenerationDurationMs: 0,
      totalThroughputOutputTokens: 0,
      totalTimedGenerationDurationMs: 0,
      totalOutputSpeedTokens: 0,
      totalOutputSpeedDurationMs: 0,
    };
    const container = renderPanel(vi.fn().mockResolvedValue(stats));
    await act(async () => {});

    const models = container.querySelectorAll('[data-color]');
    expect(modelStats(models[0]!)).toEqual([
      ['First token', '1.2s'],
      ['Output speed', '25.0 tok/s'],
      ['Generation', '500ms'],
      ['Requests', '4'],
      ['Success rate', '75.0%'],
      ['Avg latency', '800ms'],
    ]);
    expect(modelStats(models[1]!)).toEqual([
      ['First token', '900ms'],
      ['Requests', '1'],
      ['Success rate', '100%'],
      ['Avg latency', '1.2s'],
    ]);
    expect(document.querySelector('[data-slot="tooltip-content"]')).toBeNull();
  });

  // 【補足】リクエスト全体の時間（totalOutputSpeedDurationMs）を送らない旧 daemon では、
  // 生成区間ベースの速度（170 トークン / 2 秒 = 85.0 tok/s）を使い続けることの検証。
  it('keeps the generation-window rate for daemons without request time', async () => {
    const stats = statsFixture();
    stats.models['qwen-plus::hybrid'].generation = {
      timedRequests: 4,
      totalTtftMs: 4_800,
      totalGenerationDurationMs: 2_000,
      totalThroughputOutputTokens: 170,
    };
    const container = renderPanel(vi.fn().mockResolvedValue(stats));
    await act(async () => {});

    // An older daemon's sums cover different requests; its own rate is the
    // only one they support.
    // 旧 daemon の合計値は（新方式とは）異なるリクエスト集合を対象にしているため、
    // それらから正しく求められるのは旧方式自身の速度だけである。
    expect(modelStats(container.querySelector('[data-color]')!)).toContainEqual(
      ['Output speed', '85.0 tok/s'],
    );
  });

  // 【補足】計測対象リクエストはあるが出力トークンが報告されていない場合、速度は出さず、
  // 生成時間（4500 / 3 = 1.5s）を First token（3000 / 3 = 1.0s）と並べて表示することの検証。
  it('shows generation time for timed requests without reported tokens', async () => {
    const stats = statsFixture();
    stats.models['qwen-plus::hybrid'].generation = {
      timedRequests: 3,
      totalTtftMs: 3_000,
      totalGenerationDurationMs: 4_500,
      totalThroughputOutputTokens: 0,
      totalTimedGenerationDurationMs: 4_500,
      totalOutputSpeedTokens: 0,
      totalOutputSpeedDurationMs: 0,
    };
    const container = renderPanel(vi.fn().mockResolvedValue(stats));
    await act(async () => {});

    // No usage means no rate, but the time still adds up with First token.
    // 使用量が無ければ速度は出せないが、時間は First token と足し合わせて意味を持つので表示する。
    expect(modelStats(container.querySelector('[data-color]')!)).toEqual([
      ['First token', '1.0s'],
      ['Generation', '1.5s'],
      ['Requests', '4'],
      ['Success rate', '75.0%'],
      ['Avg latency', '800ms'],
    ]);
  });

  // 【補足】タイミング表の各 dt / dd に、表示テキストと同じ title 属性（省略表示時に全文を見るため）が
  // 付くことの検証。速度は 898 / 6.8 秒 = 132.1 tok/s。
  it.each(['en', 'zh-CN'] as const)(
    'keeps full model timing labels and values in titles in %s',
    async (language) => {
      const stats = statsFixture();
      stats.models['qwen-plus::hybrid'].generation = {
        timedRequests: 4,
        totalTtftMs: 4_800,
        totalGenerationDurationMs: 2_000,
        totalThroughputOutputTokens: 898,
        totalTimedGenerationDurationMs: 2_000,
        totalOutputSpeedTokens: 898,
        totalOutputSpeedDurationMs: 6_800,
      };
      const container = renderPanel(vi.fn().mockResolvedValue(stats), language);
      await act(async () => {});

      const timing = container.querySelector('[data-color] > dl')!;
      expect(timing.textContent).toContain('132.1 tok/s');
      for (const text of timing.querySelectorAll('dt, dd')) {
        expect(text.getAttribute('title')).toBe(text.textContent);
      }
    },
  );

  // 【補足】タイミング表のラベルが中国語にローカライズされることの検証
  // （TTFT 1000 / 2 = 500ms、速度 300 / 5 秒 = 60.0 tok/s、生成 4000 / 2 = 2.0s）。
  it('localizes the model timing grid', async () => {
    const stats = statsFixture();
    stats.models['qwen-plus::hybrid'].generation = {
      timedRequests: 2,
      totalTtftMs: 1_000,
      totalGenerationDurationMs: 4_000,
      totalThroughputOutputTokens: 300,
      totalTimedGenerationDurationMs: 4_000,
      totalOutputSpeedTokens: 300,
      totalOutputSpeedDurationMs: 5_000,
    };
    const container = renderPanel(vi.fn().mockResolvedValue(stats), 'zh-CN');
    await act(async () => {});

    expect(modelStats(container.querySelector('[data-color]')!)).toEqual([
      ['首 token', '500ms'],
      ['输出速度', '60.0 tok/s'],
      ['生成', '2.0s'],
      ['请求', '4'],
      ['成功率', '75.0%'],
      ['平均延迟', '800ms'],
    ]);
  });

  // 【補足】generation が無いモデル（フィクスチャのまま）では First token などのタイミング項目を出さないことの検証。
  it('omits timing metrics for models without streamed timing', async () => {
    const container = renderPanel(vi.fn().mockResolvedValue(statsFixture()));
    await act(async () => {});

    expect(modelStats(container.querySelector('[data-color]')!)).toEqual([
      ['Requests', '4'],
      ['Success rate', '75.0%'],
      ['Avg latency', '800ms'],
    ]);
    expect(container.textContent).not.toContain('First token');
  });

  // 【補足】formatCompact の繰り上がり処理の検証。999,999,999 を M 単位で丸めると "1000M" になってしまうため、
  // 閾値で B 単位に繰り上げて "1B" と表示する。
  it('promotes compact values that round into the next unit', async () => {
    const stats = statsFixture();
    stats.models = {
      qwen: {
        api: { totalRequests: 1, totalErrors: 0, totalLatencyMs: 1 },
        tokens: {
          prompt: 1,
          candidates: 999_999_998,
          total: 999_999_999,
          cached: 0,
          thoughts: 0,
        },
      },
    };
    const container = renderPanel(vi.fn().mockResolvedValue(stats));

    await act(async () => {});

    expect(container.textContent).toContain('1B');
    expect(container.textContent).not.toContain('1000M');
  });

  // 【補足】モデル・サブエージェント・ツールの各セクションがタブ切り替えではなく 1 画面に同時表示されることの検証
  // （tablist が無い）。ツール行は "7 calls · 100% ok" の書式。
  it('shows models, subagents, and tools together', async () => {
    const getStats = vi.fn().mockResolvedValue(statsFixture());
    const container = renderPanel(getStats);
    await act(async () => {});

    expect(container.textContent).toContain('1.35M');
    expect(container.textContent).toContain('qwen-plus::hybrid');
    expect(container.textContent).toContain('echoer');
    expect(container.textContent).toContain('General-purpose');
    expect(container.textContent).toContain('review the diff');
    expect(container.textContent).toContain('Input200K');
    expect(container.textContent).toContain('Total output100K');
    expect(container.textContent).toContain('edit');
    expect(container.textContent).toContain('7 calls · 100% ok');
    expect(container.querySelector('[role="tablist"]')).toBeNull();
  });

  // 【補足】ツール名が「ローカライズ表示名 + 括弧内の実際のツール名（wire name: LLM に渡す関数名）」で
  // 表示されることの検証（messages/toolFormatting.ts の localizeToolDisplayName）。
  it('shows localized tool names with their wire names', async () => {
    const stats = statsFixture();
    stats.tools.byName = {
      grep_search: {
        count: 1,
        success: 1,
        fail: 0,
        durationMs: 10,
        decisions: { accept: 0, reject: 0, modify: 0, auto_accept: 1 },
      },
      glob: {
        count: 1,
        success: 1,
        fail: 0,
        durationMs: 10,
        decisions: { accept: 0, reject: 0, modify: 0, auto_accept: 1 },
      },
      agent: {
        count: 1,
        success: 1,
        fail: 0,
        durationMs: 10,
        decisions: { accept: 0, reject: 0, modify: 0, auto_accept: 1 },
      },
    };
    const container = renderPanel(vi.fn().mockResolvedValue(stats), 'zh-CN');
    await act(async () => {});

    expect(container.textContent).toContain('搜索内容(grep_search)');
    expect(container.textContent).toContain('查找文件(glob)');
    expect(container.textContent).toContain('智能体(agent)');
    expect(container.textContent).toContain('通用');
  });

  // 【補足】「By agent」と「Tools」のセクションは <details> で既定では閉じており、summary のクリックで開くことの検証。
  it('collapses subagents and tools by default', async () => {
    const container = renderPanel(vi.fn().mockResolvedValue(statsFixture()));
    await act(async () => {});

    const sections = Array.from(container.querySelectorAll('details')).filter(
      (section) =>
        section.querySelector(':scope > summary')?.textContent === 'By agent' ||
        section.querySelector(':scope > summary')?.textContent === 'Tools',
    );
    expect(sections).toHaveLength(2);
    expect(
      Array.from(container.querySelectorAll('details')).every(
        (section) => !section.open,
      ),
    ).toBe(true);

    act(() => sections[0]!.querySelector('summary')!.click());
    expect(sections[0]!.open).toBe(true);
  });

  // 【補足】報告された total が 入力 + candidates 以上ならその total を採用し、出力 = total − 入力 とすることの検証
  // （total=130 → 出力 30、total=140 → 出力 40。思考トークンは total に含まれる前提）。
  // モデルカード本体には Reasoning（思考）の項目は出ない（ツールチップ側にのみある）。
  it.each([
    { total: 130, expectedOutput: '30' },
    { total: 140, expectedOutput: '40' },
  ])(
    'shows complete input and output when total is $total',
    async ({ total, expectedOutput }) => {
      const stats = statsFixture();
      stats.models = {
        model: {
          api: { totalRequests: 1, totalErrors: 0, totalLatencyMs: 10 },
          tokens: {
            prompt: 100,
            candidates: 30,
            total,
            cached: 80,
            thoughts: 10,
          },
        },
      };
      const container = renderPanel(vi.fn().mockResolvedValue(stats));
      await act(async () => {});

      const modelCard = container
        .querySelector('[title="model"]')
        ?.closest('[data-color]');
      expect(modelCard?.textContent).toContain('Input100');
      expect(modelCard?.textContent).toContain('Input100 (cache rate: 80.0%)');
      expect(modelCard?.textContent).toContain(`Total output${expectedOutput}`);
      expect(modelCard?.textContent).not.toContain('Reasoning');
    },
  );

  // 【補足】prompt が 0（省略）で cached だけが報告された場合、入力を cached の値（40）とみなすことの検証。
  // モデルカードとサブエージェントカードの両方で同じ正規化が効く。出力は 52 − 40 = 12。
  it('uses cached input when prompt tokens are omitted', async () => {
    const stats = statsFixture();
    const tokens = {
      prompt: 0,
      candidates: 10,
      total: 52,
      cached: 40,
      thoughts: 2,
    };
    stats.models = {
      model: {
        api: { totalRequests: 1, totalErrors: 0, totalLatencyMs: 10 },
        tokens,
      },
    };
    stats.sources = [
      {
        id: 'agent-1',
        type: 'general-purpose',
        name: 'cached-only-agent',
        tokens,
      },
    ];
    const container = renderPanel(vi.fn().mockResolvedValue(stats));
    await act(async () => {});

    const modelCard = container
      .querySelector('[title="model"]')
      ?.closest('[data-color]');
    const subagentCard = container.querySelector('[title="cached-only-agent"]')
      ?.parentElement?.parentElement;
    expect(modelCard?.textContent).toContain('Input40');
    expect(modelCard?.textContent).toContain('Input40 (cache rate: 100.0%)');
    expect(modelCard?.textContent).toContain('Total output12');
    expect(subagentCard?.textContent).toContain('Input40');
    expect(subagentCard?.textContent).toContain('Input40 (cache rate: 100.0%)');
    expect(subagentCard?.textContent).toContain('Total output12');
  });

  // 【補足】total=0（daemon が合計を省略）の場合、入力 + candidates + 思考 で合計を導出することの検証。
  // 40 + 10 + 2 = 52（出力 12）、40 + 10 + 20 = 70（出力 30）。ヒーローの先頭テキストが合計値で始まることを確認する。
  it.each([
    { candidates: 10, thoughts: 2, expected: '52', expectedOutput: '12' },
    { candidates: 10, thoughts: 20, expected: '70', expectedOutput: '30' },
  ])(
    'derives totals when a daemon omits totals ($candidates candidates, $thoughts thoughts)',
    async ({ candidates, thoughts, expected, expectedOutput }) => {
      const stats = statsFixture();
      stats.models = {
        model: {
          api: { totalRequests: 1, totalErrors: 0, totalLatencyMs: 10 },
          tokens: {
            prompt: 40,
            candidates,
            total: 0,
            cached: 5,
            thoughts,
          },
        },
      };
      const container = renderPanel(vi.fn().mockResolvedValue(stats));
      await act(async () => {});

      const modelCard = container
        .querySelector('[title="model"]')
        ?.closest('[data-color]');
      const hero = container.firstElementChild?.firstElementChild;
      expect(hero?.textContent?.startsWith(expected)).toBe(true);
      expect(modelCard?.textContent).toContain(`Total output${expectedOutput}`);
    },
  );

  // 【補足】旧形式で報告された total（90）が 入力 + candidates（110）より小さい場合は、
  // 小さすぎる total を採用せず 110 を表示することの検証（tokenUsageTotals.ts の totalTokens にある Math.max）。
  it('does not show a legacy reported total below input plus output', async () => {
    const stats = statsFixture();
    stats.models = {
      model: {
        api: { totalRequests: 1, totalErrors: 0, totalLatencyMs: 10 },
        tokens: {
          prompt: 100,
          candidates: 10,
          total: 90,
          cached: 20,
          thoughts: 2,
        },
      },
    };
    const container = renderPanel(vi.fn().mockResolvedValue(stats));
    await act(async () => {});

    const modelCard = container
      .querySelector('[title="model"]')
      ?.closest('[data-color]');
    const hero = container.firstElementChild?.firstElementChild;
    expect(hero?.textContent?.startsWith('110')).toBe(true);
    expect(modelCard?.textContent).toContain('Total output10');
  });

  // 【補足】リクエストを持つモデルが 1 つも無ければ「まだ API 呼び出しがない」空状態を表示することの検証。
  it('shows an empty state when no model has API calls', async () => {
    const stats = statsFixture();
    stats.models = {};
    const getStats = vi.fn().mockResolvedValue(stats);
    const container = renderPanel(getStats);
    await act(async () => {});
    expect(container.textContent).toContain(
      'No API calls in this session yet.',
    );
  });

  // 【補足】最初の応答が来るまで（決して解決しない Promise で再現）は「読み込み中」を出し、
  // 空状態と誤表示しないことの検証。
  it('shows loading without reporting an empty session before the first response', () => {
    const getStats = vi.fn().mockReturnValue(new Promise(() => {}));
    const container = renderPanel(getStats);

    expect(container.textContent).toContain('Loading...');
    expect(container.textContent).not.toContain(
      'No API calls in this session yet.',
    );
  });

  // 【補足】表示中のセッション（s-2）と異なる sessionId（s-1）の統計が返ってきた場合は描画せず、
  // 「利用不可」表示にすることの検証（セッション切り替え時の取り違え防止）。
  it('does not render stats returned for another session', async () => {
    const getStats = vi.fn().mockResolvedValue(statsFixture());
    const container = renderPanel(getStats, 'en', 's-2');

    await act(async () => {});

    expect(container.textContent).toContain(
      'Token usage is unavailable for this session.',
    );
    expect(container.textContent).not.toContain('qwen-plus::hybrid');
  });

  // 【補足】エラー表示中にリトライして別セッションの統計が返った場合、前回のエラー文言を消して
  // 「利用不可」表示に切り替えることの検証。
  it('clears a previous error when retry returns another session', async () => {
    const getStats = vi
      .fn()
      .mockRejectedValueOnce(new Error('Load stats timed out'))
      .mockResolvedValueOnce(statsFixture());
    const container = renderPanel(getStats, 'en', 's-2');
    await act(async () => {});

    act(() => container.querySelector('button')!.click());
    await act(async () => {});

    expect(container.textContent).toContain(
      'Token usage is unavailable for this session.',
    );
    expect(container.textContent).not.toContain('Load stats timed out');
  });

  // 【補足】ブラウザごとに文言が異なる一時的なネットワークエラー（fetch 失敗）では、エラーを表示せず
  // ポーリングを続けることの検証（utils/sessionErrors.ts の isTransientSessionReadError で判定）。
  // vi.useFakeTimers() でタイマーを偽物にし、advanceTimersByTime(2_000) で 2 秒間隔のポーリングを即座に進める。
  it.each([
    'fetch failed',
    'Failed to fetch',
    'NetworkError when attempting to fetch resource',
    'Load failed',
  ])('keeps polling after transient transport error %s', async (message) => {
    vi.useFakeTimers();
    const getStats = vi
      .fn()
      .mockRejectedValueOnce(new TypeError(message))
      .mockResolvedValue(statsFixture());
    const container = renderPanel(getStats);
    await act(async () => {});

    expect(container.querySelector('[role="alert"]')).toBeNull();
    await act(async () => {
      vi.advanceTimersByTime(2_000);
    });
    await act(async () => {});
    expect(getStats).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('qwen-plus::hybrid');
  });

  // 【補足】sessionActions が無い場合は「読み込み中」ではなく「利用不可」を即座に表示することの検証。
  it('shows unavailable when session actions are missing', () => {
    const container = renderPanel();

    expect(container.textContent).toContain(
      'Token usage is unavailable for this session.',
    );
    expect(container.textContent).not.toContain('Loading...');
  });

  // 【補足】一時的でないエラーはメッセージ（boom）と Retry ボタンを表示し、リトライで再取得して描画できることの検証。
  it('surfaces load errors with a retry action', async () => {
    const getStats = vi
      .fn()
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce(statsFixture());
    const container = renderPanel(getStats);
    await act(async () => {});
    expect(container.textContent).toContain('boom');
    expect(container.textContent).not.toContain(
      'No API calls in this session yet.',
    );
    const retry = container.querySelector('button');
    expect(retry).not.toBeNull();
    act(() => retry!.click());
    await act(async () => {});
    expect(getStats).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('qwen-plus::hybrid');
  });

  // 【補足】パネル表示中は 2 秒ごとにポーリングし、アンマウント後は setInterval が解除されて
  // 呼び出しが増えないことの検証（タイマーのリーク防止）。
  it('polls while open and stops after unmount', async () => {
    vi.useFakeTimers();
    const getStats = vi.fn().mockResolvedValue(statsFixture());
    renderPanel(getStats);
    await act(async () => {});
    expect(getStats).toHaveBeenCalledTimes(1);
    await act(async () => {
      vi.advanceTimersByTime(2_000);
    });
    await act(async () => {});
    expect(getStats).toHaveBeenCalledTimes(2);
    // Unmount the active panel: the interval must be torn down.
    // 表示中のパネルをアンマウントする。インターバルは解除されなければならない。
    const { root } = mounted.pop()!;
    act(() => root.unmount());
    const calls = getStats.mock.calls.length;
    await act(async () => {
      vi.advanceTimersByTime(10_000);
    });
    expect(getStats.mock.calls.length).toBe(calls);
  });

  // 【補足】タブが非表示（document.visibilityState === 'hidden'）の間はポーリングを止め、表示に戻ると再開することの検証。
  // visibilityState の getter を vi.spyOn(..., 'get') で差し替えて状態を切り替えている。
  it('does not poll while the document is hidden', async () => {
    vi.useFakeTimers();
    let visibility: DocumentVisibilityState = 'hidden';
    const visibilitySpy = vi
      .spyOn(document, 'visibilityState', 'get')
      .mockImplementation(() => visibility);
    const getStats = vi.fn().mockResolvedValue(statsFixture());
    renderPanel(getStats);
    await act(async () => {});

    await act(async () => {
      vi.advanceTimersByTime(10_000);
    });

    expect(getStats).toHaveBeenCalledTimes(1);
    visibility = 'visible';
    await act(async () => {
      vi.advanceTimersByTime(2_000);
    });
    expect(getStats).toHaveBeenCalledTimes(2);
    visibilitySpy.mockRestore();
  });

  // 【補足】リクエスト中にアンマウントされた後で応答が届いても、状態を更新しないことの検証。
  // 成功時の処理で呼ばれる Date.now()（最終更新時刻用）が呼ばれないことで、mountedRef によるガードを間接的に確認する。
  // `let resolveStats!: ...` の `!` は「後で必ず代入される」とコンパイラに伝える確定代入アサーション。
  it('does not update state after an in-flight request is unmounted', async () => {
    let resolveStats!: (stats: DaemonSessionStatsStatus) => void;
    const getStats = vi.fn().mockReturnValue(
      new Promise<DaemonSessionStatsStatus>((resolve) => {
        resolveStats = resolve;
      }),
    );
    renderPanel(getStats);
    const { root } = mounted.pop()!;
    act(() => root.unmount());
    const now = vi.spyOn(Date, 'now');

    await act(async () => resolveStats(statsFixture()));

    expect(now).not.toHaveBeenCalled();
    now.mockRestore();
  });

  // 【補足】一時的でないエラーの後は自動ポーリングを一時停止し（10 秒進めても再呼び出しなし）、
  // Retry 押下で再開することの検証（エラー中に無駄な再試行を繰り返さないため）。
  it('pauses automatic polling after an error and resumes on retry', async () => {
    vi.useFakeTimers();
    const getStats = vi
      .fn()
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValue(statsFixture());
    const container = renderPanel(getStats);
    await act(async () => {});

    await act(async () => {
      vi.advanceTimersByTime(10_000);
    });
    expect(getStats).toHaveBeenCalledTimes(1);

    act(() => {
      Array.from(container.querySelectorAll<HTMLButtonElement>('button'))
        .find((button) => button.textContent === 'Retry')!
        .click();
    });
    await act(async () => {});
    expect(getStats).toHaveBeenCalledTimes(2);

    await act(async () => {
      vi.advanceTimersByTime(2_000);
    });
    expect(getStats).toHaveBeenCalledTimes(3);
  });

  // 【補足】「Daemon session is not connected」（再接続中）のエラーは利用者に見せず、
  // 読み込み中のまま次のポーリングで静かに再試行することの検証。
  it('retries silently while the session reconnects', async () => {
    vi.useFakeTimers();
    const getStats = vi
      .fn()
      .mockRejectedValueOnce(new Error('Daemon session is not connected'))
      .mockResolvedValue(statsFixture());
    const container = renderPanel(getStats);
    await act(async () => {});

    expect(container.textContent).toContain('Loading...');
    expect(container.textContent).not.toContain(
      'Daemon session is not connected',
    );

    await act(async () => {
      vi.advanceTimersByTime(2_000);
    });
    await act(async () => {});

    expect(getStats).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('qwen-plus::hybrid');
  });

  // 【補足】既存のエラー表示中にリトライして「再接続中」エラーになった場合、古いエラー表示を消すことの検証。
  it('clears an existing error when the session is reconnecting', async () => {
    const getStats = vi
      .fn()
      .mockRejectedValueOnce(new Error('boom'))
      .mockRejectedValueOnce(new Error('Daemon session is not connected'));
    const container = renderPanel(getStats);
    await act(async () => {});
    expect(container.textContent).toContain('boom');

    act(() => container.querySelector('button')!.click());
    await act(async () => {});

    expect(container.textContent).not.toContain('boom');
    expect(container.textContent).not.toContain(
      'Daemon session is not connected',
    );
  });

  // 【補足】一度データを表示した後のポーリングでエラーになった場合もエラーを表示して自動ポーリングを止め、
  // Retry で復帰することの検証。
  it('shows a polling error after data has already loaded', async () => {
    vi.useFakeTimers();
    const getStats = vi
      .fn()
      .mockResolvedValueOnce(statsFixture())
      .mockRejectedValueOnce(new Error('refresh failed'))
      .mockResolvedValue(statsFixture());
    const container = renderPanel(getStats);
    await act(async () => {});

    await act(async () => {
      vi.advanceTimersByTime(2_000);
    });
    await act(async () => {});
    expect(container.textContent).toContain('refresh failed');

    await act(async () => {
      vi.advanceTimersByTime(10_000);
    });
    expect(getStats).toHaveBeenCalledTimes(2);

    act(() => {
      Array.from(container.querySelectorAll<HTMLButtonElement>('button'))
        .find((button) => button.textContent === 'Retry')!
        .click();
    });
    await act(async () => {});
    expect(container.textContent).toContain('qwen-plus::hybrid');
  });

  // 【補足】同じサブエージェントを複数回呼び出しても id で区別して別カードにし、
  // React の key 重複警告（"same key"）が出ないことの検証。console.error をスパイして警告の有無を調べる。
  it('keeps repeated subagent invocations distinct by id', async () => {
    const stats = statsFixture();
    stats.sources = [
      { ...stats.sources![0]!, id: 'agent-1' },
      { ...stats.sources![0]!, id: 'agent-2' },
    ];
    const consoleError = vi
      .spyOn(console, 'error')
      .mockImplementation(() => {});
    const container = renderPanel(vi.fn().mockResolvedValue(stats));
    await act(async () => {});

    expect(container.querySelectorAll('[title="echoer"]')).toHaveLength(2);
    expect(
      consoleError.mock.calls.some(([message]) =>
        String(message).includes('same key'),
      ),
    ).toBe(false);
    consoleError.mockRestore();
  });

  // 【補足】旧 daemon で sources フィールド自体が無い場合は、「0 件」と誤表示せず Agent 別セクションそのものを出さないことの検証。
  it('does not present missing legacy source details as an empty result', async () => {
    const stats = statsFixture();
    delete stats.sources;
    const container = renderPanel(vi.fn().mockResolvedValue(stats));
    await act(async () => {});

    expect(container.textContent).not.toContain('By agent');
    expect(container.querySelector('[data-main-agent]')).toBeNull();
  });

  // 【補足】byName が空オブジェクト（ツール呼び出し 0 件）なら「ツール呼び出しなし」の空状態を出すことの検証。
  it('shows an empty state for a session without tool calls', async () => {
    const stats = statsFixture();
    stats.tools.byName = {};
    const container = renderPanel(vi.fn().mockResolvedValue(stats));
    await act(async () => {});

    expect(container.textContent).toContain(
      'No tool calls in this session yet.',
    );
  });

  // 【補足】旧 daemon で tools.byName が無い場合は、空状態と誤表示せず Tools セクション自体を出さないことの検証。
  // 【推測】Reflect.deleteProperty は、型の都合で delete 演算子が使いにくいプロパティを削除するために使っている。
  it('does not present missing legacy tool details as an empty result', async () => {
    const stats = statsFixture();
    Reflect.deleteProperty(stats.tools, 'byName');
    const container = renderPanel(vi.fn().mockResolvedValue(stats));
    await act(async () => {});

    expect(container.textContent).not.toContain('Tools');
    expect(container.textContent).not.toContain(
      'No tool calls in this session yet.',
    );
  });

  // 【補足】更新ボタン（Refresh）と最終更新時刻が、総トークン表示と同じヘッダー内に配置されることの検証。
  it('places refresh and updated time beside the total', async () => {
    const container = renderPanel(vi.fn().mockResolvedValue(statsFixture()));
    await act(async () => {});
    const refresh = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Refresh"]',
    );
    expect(refresh?.parentElement?.parentElement?.textContent).toContain(
      '1.35M',
    );
    expect(refresh?.parentElement?.textContent).toContain('Updated');
  });

  // 【補足】成功率の表示と重要度レベル（data-level）の閾値の検証。
  //   - 100% のみ ok、90% 以上は warning、90% 未満は error
  //   - 99.95% のように四捨五入で 100% に見える値も 99.9% に抑える（失敗があるのに 100% と表示しないため）
  // 概要とモデルカードの両方でアイコン（svg）とレベルが付き、title に「N 件中 M 件失敗」などの詳細が入る。
  it.each([
    { requests: 2_000, errors: 1, rate: '99.9%', level: 'warning' },
    { requests: 10, errors: 1, rate: '90.0%', level: 'warning' },
    { requests: 10, errors: 2, rate: '80.0%', level: 'error' },
    { requests: 3, errors: 3, rate: '0.0%', level: 'error' },
    { requests: 3, errors: 0, rate: '100%', level: 'ok' },
  ])(
    'shows $rate success as $level for $errors of $requests failed',
    async ({ requests, errors, rate, level }) => {
      const stats = statsFixture();
      stats.models = {
        qwen: {
          api: {
            totalRequests: requests,
            totalErrors: errors,
            totalLatencyMs: 100,
          },
          tokens: {
            prompt: 10,
            candidates: 5,
            total: 15,
            cached: 0,
            thoughts: 0,
          },
        },
      };
      const container = renderPanel(vi.fn().mockResolvedValue(stats));
      await act(async () => {});

      const overview = container.querySelector('dl')!;
      const outcome = overview.querySelector('[data-level]')!;
      expect(outcome.getAttribute('data-level')).toBe(level);
      expect(outcome.querySelector('svg')).not.toBeNull();
      expect(overview.textContent).toContain(`Success rate${rate}`);
      const model = container.querySelector('[data-color]')!;
      expect(modelStats(model)).toContainEqual(['Success rate', rate]);
      expect(
        model.querySelector('[data-level]')?.getAttribute('data-level'),
      ).toBe(level);
      expect(model.querySelector('[data-level]')?.getAttribute('title')).toBe(
        errors === 0
          ? `All ${requests.toLocaleString('en-US')} requests succeeded`
          : `${errors} of ${requests.toLocaleString('en-US')} requests failed`,
      );
    },
  );

  // 【補足】ヒーローの出力速度がモデル横断のトークン重み付け（総トークン ÷ 総時間）で計算されることの検証。
  // (200 + 400) トークン ÷ (5 + 3) 秒 = 75.0 tok/s。平均 TTFT は (3000 + 1000) / 4 リクエスト = 1.0s。
  it('shows session output speed across timed models', async () => {
    const stats = statsFixture();
    stats.models['qwen-plus::hybrid'].generation = {
      timedRequests: 3,
      totalTtftMs: 3_000,
      totalGenerationDurationMs: 2_000,
      totalThroughputOutputTokens: 200,
      totalTimedGenerationDurationMs: 2_000,
      totalOutputSpeedTokens: 200,
      totalOutputSpeedDurationMs: 5_000,
    };
    stats.models['qwen-max::auto'].generation = {
      timedRequests: 1,
      totalTtftMs: 1_000,
      totalGenerationDurationMs: 2_000,
      totalThroughputOutputTokens: 400,
      totalTimedGenerationDurationMs: 2_000,
      totalOutputSpeedTokens: 400,
      totalOutputSpeedDurationMs: 3_000,
    };
    const container = renderPanel(vi.fn().mockResolvedValue(stats), 'zh-CN');
    await act(async () => {});

    const overview = container.querySelector('dl')!;
    expect(
      Array.from(overview.querySelectorAll(':scope > div > dt')).map(
        (label) => label.textContent,
      ),
    ).toEqual(['输入', '总输出', '成功率', '输出速度']);
    // 600 tokens over 4 s of TTFT plus 4 s of generation; TTFT averaged
    // over 4 requests.
    // 600 トークンを「TTFT 4 秒 + 生成 4 秒」で割る。TTFT は 4 リクエストで平均する。
    expect(overview.lastElementChild?.textContent).toBe(
      '输出速度75.0 tok/s首 token 平均 1.0s',
    );
  });

  // 【補足】ポーリングでトークン量の順位が入れ替わっても、各モデルの色（data-color）は変わらないことの検証
  // （色は入力オブジェクトでの出現順で決まるため。カードの並び順だけが変わる）。
  it('keeps each model color when the token ranking changes', async () => {
    vi.useFakeTimers();
    const first = statsFixture();
    const second = statsFixture();
    second.models['qwen-max::auto'].tokens = {
      prompt: 5_000_000,
      candidates: 100_000,
      total: 5_100_000,
      cached: 0,
      thoughts: 0,
    };
    const getStats = vi
      .fn()
      .mockResolvedValueOnce(first)
      .mockResolvedValue(second);
    const container = renderPanel(getStats);
    await act(async () => {});
    const colors = () =>
      Array.from(container.querySelectorAll('[data-color]')).map((card) => [
        card.querySelector('[title]')?.getAttribute('title'),
        card.getAttribute('data-color'),
      ]);
    expect(colors()).toEqual([
      ['qwen-plus::hybrid', '0'],
      ['qwen-max::auto', '1'],
    ]);

    await act(async () => {
      vi.advanceTimersByTime(2_000);
    });
    await act(async () => {});

    expect(colors()).toEqual([
      ['qwen-max::auto', '1'],
      ['qwen-plus::hybrid', '0'],
    ]);
  });

  // 【補足】色は 6 色まで（実装の MODEL_COLOR_COUNT）で、7 番目以降のモデルは共通の中立色 'other' になることの検証。
  // シェア凡例はトークン降順なので、出現順が後の model-7、model-6 が先頭に来る。
  it('gives models past the sixth a shared neutral color', async () => {
    const stats = statsFixture();
    stats.models = Object.fromEntries(
      Array.from({ length: 8 }, (_, index) => [
        `model-${index}`,
        {
          api: { totalRequests: 1, totalErrors: 0, totalLatencyMs: 100 },
          tokens: {
            prompt: 100 * (index + 1),
            candidates: 10,
            total: 100 * (index + 1) + 10,
            cached: 0,
            thoughts: 0,
          },
        },
      ]),
    );
    const container = renderPanel(vi.fn().mockResolvedValue(stats));
    await act(async () => {});

    expect(
      Array.from(
        container.querySelectorAll(
          '[data-testid="token-usage-model-shares"] li',
        ),
      ).map((item) => item.getAttribute('data-share-color')),
    ).toEqual(['other', 'other', '5', '4', '3', '2', '1', '0']);
  });

  // 【補足】モデルが 1 つだけならシェアの積み上げバーは意味が無いので表示しないことの検証。
  it('omits the model share bar for a single model', async () => {
    const stats = statsFixture();
    delete (stats.models as Record<string, unknown>)['qwen-max::auto'];
    const container = renderPanel(vi.fn().mockResolvedValue(stats));
    await act(async () => {});

    expect(container.querySelectorAll('[data-color]')).toHaveLength(1);
    expect(
      container.querySelector('[data-testid="token-usage-model-shares"]'),
    ).toBeNull();
  });

  // 【補足】速度推移グラフ用のフィクスチャ。qwen-plus に 4 件、qwen-max に 2 件のリクエストごとの計測サンプル
  // （timingSamples）と、qwen-plus に失敗履歴（failures: 種別ごとの件数 byKind と直近の失敗 recent）を追加する。
  // source: 'explorer' はサブエージェント由来のサンプルであることを示す。
  function timedStats(): DaemonSessionStatsStatus {
    const stats = statsFixture();
    const at = (minute: number) => Date.UTC(2026, 10, 2, 6, minute);
    stats.models['qwen-plus::hybrid'].timingSamples = [
      { at: at(0), ttftMs: 1_000, generationMs: 2_000, outputTokens: 100 },
      { at: at(1), ttftMs: 1_200, generationMs: 1_000, outputTokens: 80 },
      // A short generation window still has a rate: TTFT is in the time.
      // 生成区間が短くても速度は求まる（時間に TTFT が含まれるため）。
      { at: at(2), ttftMs: 900, generationMs: 50, outputTokens: 10 },
      {
        at: at(3),
        ttftMs: 1_500,
        generationMs: 4_000,
        outputTokens: 120,
        source: 'explorer',
      },
    ];
    stats.models['qwen-plus::hybrid'].failures = {
      byKind: { timeout: 1, '429': 2 },
      recent: [
        { at: at(1), kind: '429' },
        { at: at(2), kind: '429' },
        { at: at(3), kind: 'timeout', source: 'explorer' },
      ],
    };
    stats.models['qwen-max::auto'].timingSamples = [
      { at: at(1), ttftMs: 400, generationMs: 1_000, outputTokens: 150 },
      { at: at(2), ttftMs: 500, generationMs: 1_000, outputTokens: 130 },
    ];
    return stats;
  }

  // 【補足】速度推移グラフの点（circle）の色属性を並べて返すヘルパー。どのモデルの点が何個描かれているかの確認に使う。
  function seriesDots(container: HTMLElement) {
    const trend = container.querySelector('[data-testid="token-usage-trend"]')!;
    return Array.from(trend.querySelectorAll('circle')).map((dot) =>
      dot.getAttribute('data-share-color'),
    );
  }

  // 【補足】速度推移グラフ（TokenUsageTrend）の検証:
  //   - リクエストごとに点を描き、色はモデルカードと一致（qwen-plus 4 点、qwen-max 2 点）、モデルごとの折れ線（path）が 2 本
  //   - 失敗は別マーカー（色属性の無い path）で 3 件描かれる
  //   - aria-label に各モデルの中央値（median）速度を含める
  //   - 速度 / TTFT の切り替えボタン（aria-pressed）と、凡例ボタンによる系列の表示・非表示
  //   - 最後に残った表示中の系列を隠そうとすると、全系列の表示に戻る
  it('plots each timed request per model and marks failures', async () => {
    const container = renderPanel(vi.fn().mockResolvedValue(timedStats()));
    await act(async () => {});
    const trend = container.querySelector('[data-testid="token-usage-trend"]')!;

    expect(trend.querySelector('h3')?.textContent).toBe('Speed over time');
    // Every sample has a speed, the 50 ms window included; colors follow
    // the model cards.
    // すべてのサンプルに速度がある（50ms の区間も含む）。色はモデルカードに合わせる。
    expect(seriesDots(container)).toEqual(['0', '0', '0', '0', '1', '1']);
    expect(trend.querySelectorAll('path[data-share-color]')).toHaveLength(2);
    expect(trend.textContent).toContain('Failed');
    expect(
      Array.from(trend.querySelectorAll('svg > path')).filter(
        (path) => !path.hasAttribute('data-share-color'),
      ),
    ).toHaveLength(3);
    expect(trend.querySelector('svg')?.getAttribute('aria-label')).toBe(
      'Output speed per request over time. Median: qwen-plus::hybrid 28, qwen-max::auto 97',
    );

    const [speedButton, ttftButton] = Array.from(
      trend.querySelectorAll<HTMLButtonElement>('[role="group"] button'),
    );
    expect(speedButton?.getAttribute('aria-pressed')).toBe('true');
    await act(async () => ttftButton!.click());
    expect(ttftButton?.getAttribute('aria-pressed')).toBe('true');
    expect(seriesDots(container)).toEqual(['0', '0', '0', '0', '1', '1']);
    expect(trend.textContent).toContain('seconds');

    const legend = Array.from(
      trend.querySelectorAll<HTMLButtonElement>('ul button'),
    );
    expect(legend.map((button) => button.textContent)).toEqual([
      'qwen-plus::hybrid',
      'qwen-max::auto',
    ]);
    await act(async () => legend[0]!.click());
    expect(legend[0]?.getAttribute('aria-pressed')).toBe('false');
    expect(seriesDots(container)).toEqual(['1', '1']);
    // Hiding the last visible series shows every series again.
    // 最後に表示されている系列を隠すと、全系列が再び表示される。
    await act(async () => legend[1]!.click());
    expect(legend.map((b) => b.getAttribute('aria-pressed'))).toEqual([
      'true',
      'true',
    ]);
  });

  // 【補足】グラフ上でポインターを動かすと、最寄りのリクエストをツールチップに表示することの検証。
  //   1. qwen-plus の点の座標へ pointermove → モデル名・速度（100 トークン / 3 秒 = 33.3 tok/s）・TTFT・出力トークン数を表示
  //   2. 失敗マーカー（path の d 属性 "Mx,y" から座標を正規表現で取り出す）付近へ移動 → "Failed · 429" を表示
  //   3. pointerleave の後で遠く（-500, -500）へ移動 → ツールチップが消える
  it('shows the nearest request in a tooltip on pointer move', async () => {
    const container = renderPanel(vi.fn().mockResolvedValue(timedStats()));
    await act(async () => {});
    const trend = container.querySelector('[data-testid="token-usage-trend"]')!;
    const svg = trend.querySelector('svg')!;
    const move = async (x: number, y: number) =>
      act(async () => {
        svg.dispatchEvent(
          new MouseEvent('pointermove', {
            bubbles: true,
            clientX: x,
            clientY: y,
          }),
        );
      });
    const lastDot = Array.from(svg.querySelectorAll('circle')).find(
      (dot) => dot.getAttribute('data-share-color') === '0',
    )!;
    await move(
      Number(lastDot.getAttribute('cx')),
      Number(lastDot.getAttribute('cy')),
    );
    const tooltip = trend.querySelector('[role="tooltip"]');
    expect(tooltip?.textContent).toMatch(/^qwen-plus::hybrid/);
    expect(tooltip?.textContent).toContain('33.3 tok/s · first token 1.0s');
    expect(tooltip?.textContent).toContain('100 output tokens in 3.0s');

    const failure = Array.from(svg.querySelectorAll('svg > path')).find(
      (path) => !path.hasAttribute('data-share-color'),
    )!;
    const [, fx, fy] = /^M([\d.]+),([\d.]+)/.exec(failure.getAttribute('d')!)!;
    await move(Number(fx) + 3.5, Number(fy) + 3.5);
    expect(trend.querySelector('[role="tooltip"]')?.textContent).toContain(
      'Failed · 429',
    );

    await act(async () => {
      svg.dispatchEvent(new MouseEvent('pointerleave', { bubbles: false }));
    });
    await move(-500, -500);
    expect(trend.querySelector('[role="tooltip"]')).toBeNull();
  });

  // 【補足】モデルカードに速度分布（p50 = 中央値、p10–p90 = 10〜90 パーセンタイルの範囲）と、
  // 失敗の種別ごとの件数（件数の降順）を表示することの検証（中国語 UI）。失敗の無い qwen-max には失敗行を出さない。
  it('shows per-model speed spread and failure kinds on cards', async () => {
    const container = renderPanel(
      vi.fn().mockResolvedValue(timedStats()),
      'zh-CN',
    );
    await act(async () => {});
    const [plus, max] = Array.from(container.querySelectorAll('[data-color]'));

    // Speeds over TTFT plus generation: 33.3, 36.4, 10.5 and 21.8 tok/s.
    // 速度は「TTFT + 生成時間」に対するもの: 33.3、36.4、10.5、21.8 tok/s。
    expect(
      plus?.querySelector('[data-testid="token-usage-speed-spread"]')
        ?.textContent,
    ).toBe('p50 28 · p10–p90 14–35 tok/s');
    expect(plus?.textContent).toContain('失败：429 ×2 · timeout ×1');
    expect(
      max?.querySelector('[data-testid="token-usage-speed-spread"]')
        ?.textContent,
    ).toBe('p50 97 · p10–p90 89–105 tok/s');
    expect(max?.textContent).not.toContain('失败：');
    expect(
      container.querySelector('[data-testid="token-usage-trend"] h3')
        ?.textContent,
    ).toBe('速度趋势');
  });

  // 【補足】旧 daemon（generation に totalOutputSpeedDurationMs が無い）では、カードの速度もサンプルごとの速度も
  // 生成区間ベース（TTFT を含まない）で計算することの検証。旧方式の判定はセッション単位なので、
  // generation を持たない qwen-max のサンプルにも同じ規則が適用される。
  it('keeps generation-window sample speeds for daemons without request time', async () => {
    const stats = timedStats();
    stats.models['qwen-plus::hybrid'].generation = {
      timedRequests: 4,
      totalTtftMs: 4_600,
      totalGenerationDurationMs: 7_000,
      totalThroughputOutputTokens: 300,
    };
    const container = renderPanel(vi.fn().mockResolvedValue(stats));
    await act(async () => {});
    const [plus, max] = Array.from(container.querySelectorAll('[data-color]'));

    // The card and its samples share the older daemon's rule: tokens over the
    // generation window, without the 50 ms one: 50, 80 and 30 tok/s.
    // カードとそのサンプルは旧 daemon の規則を共有する: 生成区間に対するトークン数で求め、
    // 50ms の区間は除外する（50、80、30 tok/s）。
    expect(modelStats(plus!)).toContainEqual(['Output speed', '42.9 tok/s']);
    expect(
      plus?.querySelector('[data-testid="token-usage-speed-spread"]')
        ?.textContent,
    ).toBe('p50 50 · p10–p90 34–74 tok/s');
    expect(
      max?.querySelector('[data-testid="token-usage-speed-spread"]')
        ?.textContent,
    ).toBe('p50 140 · p10–p90 132–148 tok/s');
    expect(seriesDots(container)).toEqual(['0', '0', '0', '1', '1']);
  });

  // 【補足】タイミングサンプルを送らない daemon では、速度推移グラフも速度分布も表示しないことの検証。
  it('omits the trend for daemons without timing samples', async () => {
    const container = renderPanel(vi.fn().mockResolvedValue(statsFixture()));
    await act(async () => {});

    expect(
      container.querySelector('[data-testid="token-usage-trend"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="token-usage-speed-spread"]'),
    ).toBeNull();
  });
});
