// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider, type WebShellLanguage } from '../../i18n';

// 【補足】このファイルの役割: トークン使用量ダッシュボードのタブ UsageDashboardTab.tsx のコンポーネントテスト。
// daemon の useUsageDashboard() フックをモックし、集計データ（合計/入力/出力トークン、キャッシュ率、
// モデル別シェア、スキル呼び出し回数、日別推移、ヒートマップ）が正しく表示されるか、
// 期間トグル（Today/7D/30D）の選択がフックの range 引数に渡って再取得を起こすか、
// 空・読み込み中・エラー状態、多言語表示（en/zh-CN/zh-TW/ru）を検証する。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// 【補足】モック版 useUsageDashboard() が返す値の形。テストごとに mockState を差し替えて状態を作る。
interface HookState {
  dashboard: unknown;
  loading: boolean;
  error: Error | null;
  reload: () => Promise<void>;
}

const reload = vi.fn(async () => undefined);
let mockState: HookState = {
  dashboard: undefined,
  loading: false,
  error: null,
  reload,
};
// Captures the options the tab passes to the hook, so we can assert the
// selected range flows through (which is what drives the refetch).
// タブがフックに渡したオプションを記録し、選択した期間（range）がフックまで
// 流れていること（それが再取得のきっかけになる）を検証できるようにする。
let lastUsageOpts: { range?: string } | undefined;

// 【補足】フック呼び出し時の引数を lastUsageOpts に保存し、現在の mockState を返すモック。
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useUsageDashboard: (opts: { range?: string } = {}) => {
    lastUsageOpts = opts;
    return mockState;
  },
}));

const { UsageDashboardTab } = await import('./UsageDashboardTab');

// Numbers mirror the design mockup so the test doubles as a visual spec.
// 数値はデザインモックアップと同じにしてあり、テストが見た目の仕様書も兼ねる。
// 【補足】overrides で一部のフィールドだけ差し替えられる（スプレッド構文 `...overrides` で後勝ち上書き）。
function makeDashboard(overrides: Record<string, unknown> = {}) {
  return {
    generatedAt: '2026-07-06T00:00:00.000Z',
    range: 'today',
    summary: {
      totalTokens: 746_700_000,
      inputTokens: 742_100_000,
      outputTokens: 4_600_000,
      cachedTokens: 712_416_000,
      thoughtsTokens: 0,
      requests: 4682,
      sessions: 109,
      toolCalls: 6367,
      linesAdded: 900,
      linesRemoved: 23,
      cacheReadRate: 0.96,
    },
    models: [
      {
        model: 'gpt-5.5',
        totalTokens: 4_170_500_000,
        cacheReadRate: 0.92,
        share: 0.44,
      },
      {
        model: 'claude-opus-4-8',
        totalTokens: 3_310_000_000,
        cacheReadRate: 0.98,
        share: 0.35,
      },
    ],
    skills: [
      { name: 'qreview', count: 5733 },
      { name: 'simplify', count: 1 },
    ],
    daily: [
      { date: '2026-06-30', tokens: 1_700_000_000, sessions: 580 },
      { date: '2026-07-01', tokens: 1_500_000_000, sessions: 490 },
      { date: '2026-07-06', tokens: 800_000_000, sessions: 110 },
    ],
    heatmap: {
      '2026-07-06': { tokens: 746_700_000, cacheReadRate: 0.96 },
      '2026-05-01': { tokens: 120_000_000, cacheReadRate: 0.9 },
    },
    heatmapDays: 183,
    ...overrides,
  };
}

let container: HTMLDivElement | null = null;
let root: Root | null = null;

function renderTab(language: WebShellLanguage = 'en') {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <I18nProvider language={language}>
        <UsageDashboardTab />
      </I18nProvider>,
    );
  });
}

// 【補足】期間トグル（role="group" 内のボタン群: Today/7D/30D）を取得するヘルパー。
function segments(): HTMLButtonElement[] {
  return Array.from(
    container!.querySelectorAll<HTMLButtonElement>('[role="group"] button'),
  );
}

/** Strip grouping separators so digit assertions survive locale differences. （桁区切り（空白・カンマ）を取り除き、ロケールによる表記差があっても数値の検証が通るようにする。） */
function digits(): string {
  return (container!.textContent ?? '').replace(/[\s,]/g, '');
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  lastUsageOpts = undefined;
});

describe('UsageDashboardTab', () => {
  // 【補足】メイン表示（合計トークン）、内訳、統計タイル、ヒートマップが集計データから描画されることを検証。
  it('renders hero, stats, breakdown and heatmap from the dashboard', () => {
    mockState = {
      dashboard: makeDashboard(),
      loading: false,
      error: null,
      reload,
    };
    renderTab();
    const text = digits();
    // Hero + compact token breakdown.
    // ヒーロー（大きく表示する合計値）とコンパクトなトークン内訳。
    expect(text).toContain('746.7M');
    expect(text).toContain('742.1M');
    expect(text).toContain('4.6M');
    expect(text).toContain('96%');
    // Stat tiles.
    // 統計タイル。
    expect(text).toContain('109');
    expect(text).toContain('4682');
    expect(text).toContain('6367');
    expect(text).toContain('923'); // changes = linesAdded + linesRemoved （変更行数 = 追加行数 + 削除行数 の合計）

    // Heatmap grid rendered with a full trailing window of day cells.
    // ヒートマップのグリッドが、直近期間分の日セルをすべて含んで描画される。
    const grid = container!.querySelector('[aria-label="Token Heatmap"]');
    expect(grid).not.toBeNull();
    expect(grid!.querySelectorAll('div').length).toBeGreaterThan(150);
  });

  // 【補足】思考（reasoning）トークンを出力トークンに二重加算しないことを検証する回帰テスト。
  it('shows the output tile without billing reasoning twice', () => {
    // The server already counted reasoning once in outputTokens; thoughtsTokens
    // is the raw subset of it. Adding the two would render 5.8M under a 746.7M
    // hero whose input + output is 742.1M + 4.6M.
    // サーバーは outputTokens に reasoning（思考トークン）を既に 1 回含めており、thoughtsTokens は
    // その内訳の生の値にすぎない。2 つを足すと、入力 + 出力が 742.1M + 4.6M である 746.7M の
    // ヒーロー表示の下に 5.8M と表示されてしまう。
    mockState = {
      dashboard: makeDashboard({
        summary: { ...makeDashboard().summary, thoughtsTokens: 1_200_000 },
      }),
      loading: false,
      error: null,
      reload,
    };
    renderTab();
    const text = digits();
    expect(text).toContain('4.6M');
    expect(text).not.toContain('5.8M');
  });

  // 【補足】モデル別シェア行、スキル呼び出し表、日別トークンの折れ線グラフ（SvgLineChart）が描画されることを検証。
  it('renders model share, skill table, and daily charts', () => {
    mockState = {
      dashboard: makeDashboard(),
      loading: false,
      error: null,
      reload,
    };
    renderTab();
    const text = digits();

    // Model-share rows: name, share %, and "tokens · cache %" meta.
    // モデル別シェアの行: モデル名、シェア %、「トークン数 · キャッシュ %」のメタ情報。
    expect(text).toContain('gpt-5.5');
    expect(text).toContain('claude-opus-4-8');
    expect(text).toContain('44%');
    expect(text).toContain('4170.5M');
    expect(text).toContain('cache92%');

    // Skill-calls table.
    // スキル呼び出し回数の表。
    expect(text).toContain('qreview');
    expect(text).toContain('5733');

    // Daily tokens renders as an inline SvgLineChart (svg[role="img"]).
    // 日別トークンはインラインの SvgLineChart（svg[role="img"]）として描画される。
    expect(
      container!.querySelectorAll('svg[role="img"]').length,
    ).toBeGreaterThanOrEqual(1);
    // The label states that daily sessions count distinct active sessions per day.
    // ラベルには、日別セッション数が「1 日あたりの異なるアクティブセッション数」であることが明記される。
    expect(text).toContain('activesessionsperday');
  });

  // 【補足】it.each はパラメータ化テスト（JUnit の @ParameterizedTest 相当）。各言語で
  // 「1 日あたりのアクティブセッション」ラベルが翻訳されていることを検証する。`as const` で
  // 配列要素をリテラル型のタプルとして固定し、language 引数を WebShellLanguage 型に適合させている。
  it.each([
    ['en', 'active sessions per day'],
    ['zh-CN', '每日活跃会话数'],
    ['zh-TW', '每日活躍會話數'],
    ['ru', 'активные сессии по дням'],
  ] as const)('labels active sessions in %s', (language, label) => {
    mockState = {
      dashboard: makeDashboard(),
      loading: false,
      error: null,
      reload,
    };
    renderTab(language);

    expect(container!.textContent).toContain(label);
  });

  // 【補足】期間トグルの表示と aria-pressed（押下状態）、選択がフックの range（today→week）に反映されることを検証。
  it('renders the Today/7D/30D toggle and passes the selected range to the hook', () => {
    mockState = {
      dashboard: makeDashboard(),
      loading: false,
      error: null,
      reload,
    };
    renderTab();
    const btns = segments();
    expect(btns.map((b) => b.textContent)).toEqual(['Today', '7D', '30D']);
    // Default is Today.
    // 既定は Today。
    expect(btns[0]!.getAttribute('aria-pressed')).toBe('true');
    expect(btns[1]!.getAttribute('aria-pressed')).toBe('false');
    expect(lastUsageOpts?.range).toBe('today');

    // Selecting 7D flips the pressed state and refetches with range=week.
    // 7D を選ぶと押下状態が切り替わり、range=week で再取得する。
    act(() => {
      btns[1]!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const after = segments();
    expect(after[1]!.getAttribute('aria-pressed')).toBe('true');
    expect(after[0]!.getAttribute('aria-pressed')).toBe('false');
    expect(lastUsageOpts?.range).toBe('week');
  });

  // 【補足】ヒーローのラベルはクリック直後の選択値ではなく、サーバーが返した dashboard.range に従うことを検証
  // （再取得完了前に表示とデータが食い違うのを防ぐため）。
  it('labels the hero with the range the server echoed', () => {
    mockState = {
      dashboard: makeDashboard({ range: 'month' }),
      loading: false,
      error: null,
      reload,
    };
    renderTab();
    // Hero label follows dashboard.range (server echo), not the pending click.
    // ヒーローのラベルは、保留中のクリックではなく dashboard.range（サーバーが返した値）に従う。
    expect(container!.textContent ?? '').toContain('Last 30 days');
  });

  // 【補足】使用量がすべて 0 のとき空状態メッセージを表示し、ヒートマップを描かないことを検証。
  it('shows the empty state and no heatmap when there is no usage', () => {
    mockState = {
      dashboard: makeDashboard({
        summary: {
          totalTokens: 0,
          inputTokens: 0,
          outputTokens: 0,
          cachedTokens: 0,
          thoughtsTokens: 0,
          requests: 0,
          sessions: 0,
          toolCalls: 0,
          linesAdded: 0,
          linesRemoved: 0,
          cacheReadRate: 0,
        },
        models: [],
        skills: [],
        daily: [],
        heatmap: {},
      }),
      loading: false,
      error: null,
      reload,
    };
    renderTab();
    expect(container!.textContent ?? '').toContain(
      'No token usage recorded yet.',
    );
    expect(container!.querySelector('[aria-label="Token Heatmap"]')).toBeNull();
  });

  // 【補足】データ到着前は読み込み中表示を出しつつ、期間トグルは表示されていることを検証。
  it('shows a loading placeholder before data arrives (toggle still present)', () => {
    mockState = { dashboard: undefined, loading: true, error: null, reload };
    renderTab();
    expect(container!.textContent ?? '').toContain('Loading usage');
    // The period toggle renders even before the first payload lands.
    // 期間トグルは最初のデータが届く前から表示される。
    expect(segments()).toHaveLength(3);
  });

  // 【補足】フックが error を返したとき、失敗メッセージとエラー内容が表示されることを検証。
  it('surfaces an error when the load fails', () => {
    mockState = {
      dashboard: undefined,
      loading: false,
      error: new Error('daemon offline'),
      reload,
    };
    renderTab();
    const text = container!.textContent ?? '';
    expect(text).toContain('Failed to load usage');
    expect(text).toContain('daemon offline');
  });

  // 【補足】zh-CN 指定時にラベルが簡体字中国語で表示されることを検証。
  it('renders localized labels in zh-CN', () => {
    mockState = {
      dashboard: makeDashboard(),
      loading: false,
      error: null,
      reload,
    };
    renderTab('zh-CN');
    const text = container!.textContent ?? '';
    expect(text).toContain('今日');
    expect(text).toContain('Token 拆分');
    expect(text).toContain('Token 热力图');
  });
});
