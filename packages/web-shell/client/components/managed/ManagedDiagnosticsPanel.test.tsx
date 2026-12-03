// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { ManagedDiagnosticsPanel } from './ManagedDiagnosticsPanel';
import {
  activityStatistics,
  activityPage,
} from './managed-activity.test-fixtures';
import type { ManagedDiagnosticsProvider } from './managed-agent-provider';
import {
  diagnosticContext,
  diagnosticResources,
  diagnosticStats,
  diagnosticTrace,
} from './managed-diagnostics.test-fixtures';

// 【補足】このファイルの役割: マネージドモードのセッション診断パネル ManagedDiagnosticsPanel.tsx のテスト。
// パネルは Context（コンテキスト使用量）/ Statistics（トークン・リクエスト統計とツール活動）/
// Resources（スキル・MCP サーバー）/ Child agents（子エージェントの呼び出しツリー）のタブを持ち、
// 各データを ManagedDiagnosticsProvider（Java managed-agent-server の診断 API ラッパー）から取得する。
// テストでは「不明（Unknown）」や「部分的（partial）」なデータを推測で埋めずにそのまま表示すること、
// 権限のない子セッションへのリンクを出さないこと、他セッションのデータ混入を拒否すること、
// ページング失敗・権限喪失・一時的エラーからの回復、多言語表示などを検証する。
// テストデータは managed-diagnostics.test-fixtures.ts / managed-activity.test-fixtures.ts にある。
// 呼び出し元は ManagedSessionsPage.tsx と ManagedChildSessionView.tsx。
describe('ManagedDiagnosticsPanel', () => {
  let root: Root;
  let container: HTMLDivElement;
  let provider: ManagedDiagnosticsProvider;
  let onOpenChild: ReturnType<typeof vi.fn>;
  // 【補足】各テストの前に診断プロバイダーの全メソッドをフィクスチャを返すモックで用意する。
  beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    onOpenChild = vi.fn();
    provider = {
      getContextUsage: vi.fn().mockResolvedValue(diagnosticContext),
      getStatistics: vi.fn().mockResolvedValue(diagnosticStats),
      getResources: vi.fn().mockResolvedValue(diagnosticResources),
      listAgentTrace: vi.fn().mockResolvedValue(diagnosticTrace),
      getActivityStatistics: vi.fn().mockResolvedValue(activityStatistics),
      listActivity: vi.fn().mockResolvedValue(activityPage),
    };
  });
  // 【補足】フェイクタイマーを使ったテストがあるため、後片付けで実タイマーに戻す。
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });
  // 【補足】言語を指定してパネルを描画するヘルパー。running={false} は親セッションがアイドル状態であることを表す。
  async function render(language: 'en' | 'zh-CN' | 'zh-TW' = 'en') {
    await act(async () =>
      root.render(
        <I18nProvider language={language}>
          <ManagedDiagnosticsPanel
            provider={provider}
            sessionId="s1"
            clientId="actor"
            running={false}
            onClose={vi.fn()}
            restoreFocus={vi.fn()}
            onOpenChild={onOpenChild}
          />
        </I18nProvider>,
      ),
    );
  }
  // 【補足】表示名でタブを探してクリックする。Radix UI のタブは mousedown で切り替わるため、click と併せて発火させる。
  async function selectTab(text: string) {
    const element = [
      ...document.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
    ].find((item) => item.textContent === text)!;
    expect(element).toBeDefined();
    await act(async () => {
      element.dispatchEvent(
        new MouseEvent('mousedown', { bubbles: true, button: 0 }),
      );
      element.click();
    });
  }

  // 【補足】Context タブ: 入力トークンが不明なら「Unknown」と表示し、カテゴリ別内訳はローカル推定値として示し、
  // コンテキスト変更より前のデータ（stale）である旨を表示すること、タブとパネルが aria-controls で結ばれることを検証。
  it('shows estimated categories and unknown usage independently of the saved request', async () => {
    vi.mocked(provider.getContextUsage).mockResolvedValue({
      ...diagnosticContext,
      stale: true,
      staleReasons: ['context_changed'],
    });
    await render();
    const panel = document.querySelector('[role="tabpanel"]')!;
    expect(panel.textContent).toContain('model-a');
    expect(panel.textContent).toContain('Input tokensUnknown');
    expect(panel.textContent).toContain('System prompt100');
    expect(panel.textContent).toContain('predates a context change');
    expect(panel.textContent).toContain('Categories are local estimates');
    expect(
      document
        .querySelector('[role="tab"][aria-selected="true"]')
        ?.getAttribute('aria-controls'),
    ).toBe(panel.id);
  });

  // 【補足】Statistics タブ: このセッション自身の集計値を表示し、部分的なカバレッジ（古い履歴）の注意書きを残すことを検証。
  it('displays the Session-owned model totals and preserves partial coverage', async () => {
    vi.mocked(provider.getStatistics).mockResolvedValue({
      ...diagnosticStats,
      availability: 'partial',
      coverageReasons: ['legacy_history'],
    });
    await render();
    await selectTab('Statistics');
    expect(document.body.textContent).toContain(
      'Counts belong to this Session',
    );
    expect(document.body.textContent).toContain(
      'Some observations are unavailable',
    );
    expect(document.body.textContent).toContain('Input tokens100');
    expect(document.body.textContent).toContain('Backoff retry calls0');
    expect(document.body.textContent).not.toContain('Input tokensUnknown');
  });

  // 【補足】Resources タブ（zh-CN）: 手動スキルの呼び出し可否と、過去に発見した MCP サーバー情報を表示しつつ、
  // 「サーバーが現在オンラインであることを意味しない」と明記することを検証。
  it('keeps manual Skills and historical MCP discovery visible without claiming live connectivity', async () => {
    await render('zh-CN');
    await selectTab('资源');
    expect(document.body.textContent).toContain('manual-skill');
    expect(document.body.textContent).toContain('模型可调用否');
    expect(document.body.textContent).toContain('用户可调用是');
    expect(document.body.textContent).toContain('历史发现结果');
    expect(document.body.textContent).toContain('不代表服务器当前在线');
    expect(provider.getResources).toHaveBeenCalledTimes(1);
  });

  // 【補足】zh-TW（繁体字）指定時に簡体字の翻訳が混ざらないことを検証。
  it('reads the zh-TW diagnostics cells, not the Simplified ones', async () => {
    await render('zh-TW');
    expect(document.body.textContent).toContain('系統提示詞');
    await selectTab('資源');
    expect(document.body.textContent).toContain('提示詞');
    expect(document.body.textContent).not.toContain('提示模板');
  });

  // 【補足】一部のモデル呼び出しでしか使用量が記録されていないとき、「記録済み呼び出し: 1/2」と範囲を明示することを検証。
  it('labels token totals that cover only some model calls', async () => {
    const statistics = diagnosticStats.statistics!;
    vi.mocked(provider.getStatistics).mockResolvedValue({
      ...diagnosticStats,
      availability: 'partial',
      coverageReasons: ['missing_usage'],
      statistics: {
        ...statistics,
        totals: {
          ...statistics.totals,
          requests: { ...statistics.totals.requests, total: 2, error: 1 },
        },
      },
    });
    await render();
    await selectTab('Statistics');
    expect(document.body.textContent).toContain(
      'Input tokens100 (Recorded calls: 1/2)',
    );
    expect(document.body.textContent).toContain('Reasoning tokensUnknown');
    expect(document.body.textContent).toContain(
      'Some token usage fields were not reported.',
    );
  });

  // 【補足】Child agents タブ: childSessionId が null（閲覧権限なし）の子には「Open child Session」リンクを出さず、
  // 権限のある子のリンクだけが onOpenChild を呼ぶことを検証。
  it('offers a child link only for an authorized child identity', async () => {
    vi.mocked(provider.listAgentTrace).mockResolvedValue({
      ...diagnosticTrace,
      items: [
        ...diagnosticTrace.items,
        {
          ...diagnosticTrace.items[0],
          taskId: 'restricted',
          description: 'Restricted child',
          childSessionId: null,
        },
      ],
    });
    await render();
    await selectTab('Child agents');
    const links = [
      ...document.querySelectorAll<HTMLButtonElement>('button'),
    ].filter((button) => button.textContent === 'Open child Session');
    expect(links).toHaveLength(1);
    expect(document.body.textContent).toContain('Restricted child');
    await act(async () => links[0].click());
    expect(onOpenChild).toHaveBeenCalledWith('child-a');
  });

  // 【補足】Resources の出力が切り詰められた場合や、拡張機能の帰属情報が取れない場合、
  // サーバーごとのツール発見が部分的な場合に、それぞれ説明を表示することを検証。
  it('explains resource truncation and individual partial discovery', async () => {
    const server = diagnosticResources.servers[0];
    vi.mocked(provider.getResources).mockResolvedValue({
      ...diagnosticResources,
      availability: 'partial',
      coverageReasons: ['extension_attribution_unavailable'],
      outputTruncated: true,
      servers: [
        { ...server, discovery: { ...server.discovery, tools: 'partial' } },
      ],
    });
    await render();
    await selectTab('Resources');
    expect(document.body.textContent).toContain(
      'Extension attribution is unavailable.',
    );
    expect(document.body.textContent).toContain(
      'Some resource entries were omitted',
    );
    expect(document.body.textContent).toContain('Tools · Partial');
  });

  // 【補足】観測時刻が 0（不明）なら 1970 年と誤表示せず「Unknown」とし、未完了ターンによる欠落理由を表示することを検証。
  it('shows an unknown observation time and the specific model coverage gap', async () => {
    vi.mocked(provider.getStatistics).mockResolvedValue({
      ...diagnosticStats,
      availability: 'partial',
      coverageReasons: ['unclosed_turn'],
      statistics: { ...diagnosticStats.statistics!, observedAt: 0 },
    });
    await render();
    await selectTab('Statistics');
    expect(document.body.textContent).toContain('ObservedUnknown');
    expect(document.body.textContent).toContain('A prior turn did not settle.');
    expect(document.body.textContent).not.toContain('1970');
  });

  // 【補足】次ページ取得（cursor 付き）が失敗したら古い行を消してエラーを表示しつつ、「前のページ」で戻れることを検証。
  it('keeps the previous-page control after a failed trace page without retaining old rows', async () => {
    vi.mocked(provider.listAgentTrace).mockImplementation(
      async (_session, request) => {
        if (request.cursor) throw new Error('Invalid or expired cursor');
        return { ...diagnosticTrace, nextCursor: 'older', hasMore: true };
      },
    );
    await render();
    await selectTab('Child agents');
    const button = (label: string) =>
      [...document.querySelectorAll<HTMLButtonElement>('button')].find(
        (entry) => entry.textContent === label,
      )!;
    await act(async () => button('Next page').click());
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      'Could not read diagnostics',
    );
    expect(document.body.textContent).not.toContain(
      diagnosticTrace.items[0].description!,
    );
    expect(button('Previous page').disabled).toBe(false);
    await act(async () => button('Previous page').click());
    expect(document.querySelector('[role="alert"]')).toBeNull();
    expect(document.body.textContent).toContain(
      diagnosticTrace.items[0].description!,
    );
  });

  // 【補足】Statistics の Tools 活動一覧で、ツールの実行結果（Execution）と結果の配送状態（Delivery）を独立に表示し、
  // 計測開始時点（Observed since）も示すことを検証。
  it('shows partial delivery independently of successful execution and its collection start', async () => {
    await render();
    await selectTab('Statistics');
    const tools = [
      ...document.querySelectorAll<HTMLButtonElement>('button'),
    ].find((button) => button.textContent === 'Tools')!;
    await act(async () => tools.click());
    expect(provider.listActivity).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({ kind: 'tools', limit: 50 }),
    );
    expect(document.body.textContent).toContain('Observed since');
    expect(document.body.textContent).toContain('read_file');
    expect(document.body.textContent).toContain('ExecutionSuccess');
    expect(document.body.textContent).toContain('Delivery');
    expect(document.body.textContent).toContain('DeliveryPartial');
    expect(document.body.textContent).toContain(
      'Some observations are unavailable or incomplete.',
    );
    expect(
      [...document.querySelectorAll('button')].filter(
        (button) => button.textContent === 'Refresh',
      ),
    ).toHaveLength(1);
    expect(document.body.textContent).toContain('assistant-1');
  });

  // 【補足】計測値 0 を「不明」と区別して表示すること、モデルが提案した差分行数と実際に適用された差分行数を別々に示すこと、
  // 平均実行時間を全リクエスト数（4）ではなく計測サンプル数（2）で割る（6/2 = 3.0 ms）ことを検証。
  // structuredClone はフィクスチャを深いコピーして、他テストに変更が漏れないようにするため。
  it('shows measured zero, independent model/applied lines and a sample-based duration mean', async () => {
    const statistics = structuredClone(activityStatistics);
    statistics.statistics!.tools.requested = 4;
    statistics.statistics!.tools.measurements = {
      availability: 'partial',
      recorded: '2',
      unsupported: '0',
      partial: '0',
      executionDurationMs: '6',
      executionDurationSamples: '2',
      fileSamples: '2',
      modelDiffSamples: '1',
      appliedDiffSamples: '1',
      modelLinesAdded: '3',
      modelLinesRemoved: '1',
      appliedLinesAdded: '0',
      appliedLinesRemoved: '0',
    };
    statistics.statistics!.measurementStartSequence = '9';
    vi.mocked(provider.getActivityStatistics!).mockResolvedValue(statistics);
    const page = structuredClone(activityPage);
    page.items[0].delivery = 'unavailable';
    page.items[0].measurements = {
      availability: 'available',
      sourceSequence: '9',
      executionDurationMs: '0',
      file: {
        operation: 'edit',
        status: 'unchanged',
        modelLinesAdded: '3',
        modelLinesRemoved: '1',
        appliedLinesAdded: '0',
        appliedLinesRemoved: '0',
      },
    };
    vi.mocked(provider.listActivity!).mockResolvedValue(page);
    await render();
    await selectTab('Statistics');
    await act(async () =>
      [...document.querySelectorAll('button')]
        .find((button) => button.textContent === 'Tools')!
        .click(),
    );
    const text = document.body.textContent!;
    expect(text).toContain('3.0 ms');
    expect(text).not.toContain('1.5 ms');
    expect(text).toContain('0 ms');
    expect(text).toContain('+3 / −1');
    expect(text).toContain('+0 / −0');
    expect(text).toContain('Unchanged');
    expect(text).toContain('First measurement sequence');
    expect(text).toContain('DeliveryUnavailable');
  });

  // 【補足】応答のセッション ID や種別（kind）が要求と食い違う場合はデータを表示せずエラーにすることを検証
  // （他セッションのデータ混入を防ぐ防御的チェック）。
  it.each(['statistics-session', 'page-session', 'page-kind'])(
    'rejects mismatched activity identity: %s',
    async (mismatch) => {
      if (mismatch === 'statistics-session')
        vi.mocked(provider.getActivityStatistics!).mockResolvedValue({
          ...activityStatistics,
          sessionId: 'foreign',
        });
      else
        vi.mocked(provider.listActivity!).mockResolvedValue({
          ...activityPage,
          ...(mismatch === 'page-session'
            ? { sessionId: 'foreign' }
            : { kind: 'skills' as const }),
        });
      await render();
      await selectTab('Statistics');
      const tools = [...document.querySelectorAll('button')].find(
        (button) => button.textContent === 'Tools',
      )!;
      await act(async () => tools.click());
      expect(document.querySelector('[role="alert"]')?.textContent).toContain(
        'Could not read diagnostics',
      );
      expect(document.body.textContent).not.toContain('assistant-1');
      expect(document.body.textContent).not.toContain('read_file');
    },
  );

  // 【補足】子セッション自身の使用量を表示する際も、partial / unsupported の可用性表示を保つことを検証。
  it.each(['partial', 'unsupported'] as const)(
    'preserves %s availability beside a child Session own usage',
    async (availability) => {
      vi.mocked(provider.getStatistics).mockImplementation(
        async (sessionId) => ({
          ...diagnosticStats,
          sessionId,
          availability,
        }),
      );
      await render();
      await selectTab('Child agents');
      const own = [...document.querySelectorAll('button')].find(
        (button) => button.textContent === 'View own usage',
      )!;
      await act(async () => own.click());
      expect(document.body.textContent).toContain(
        availability === 'partial'
          ? 'Some observations are unavailable or incomplete.'
          : 'This Session has no supported diagnostic records.',
      );
      if (availability === 'partial')
        expect(document.body.textContent).toContain('Total tokens: 110');
    },
  );

  // 【補足】フェイクタイマーで 5 秒進めて定期再取得を起こし、権限が取り消されて失敗したら表示中のツリーを消すことを検証
  // （権限を失ったデータを画面に残さないため）。
  it('clears a stopped Session tree when the next visible permission check fails', async () => {
    vi.mocked(provider.listAgentTrace).mockResolvedValue({
      ...diagnosticTrace,
      items: [{ ...diagnosticTrace.items[0], state: 'completed' }],
    });
    await render();
    vi.useFakeTimers();
    await selectTab('Child agents');
    expect(document.querySelectorAll('[role="treeitem"]')).toHaveLength(1);
    vi.mocked(provider.listAgentTrace).mockRejectedValue(
      new Error('Access revoked'),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(document.querySelectorAll('[role="treeitem"]')).toHaveLength(0);
    expect(document.body.textContent).toContain('Could not read diagnostics');
  });

  // 【補足】親がアイドルでも実行中の子の使用量は定期的に再取得し、一時的な失敗から自動回復することを検証。
  it('refreshes active child usage after a transient failure while the parent is idle', async () => {
    let childReads = 0;
    vi.mocked(provider.listAgentTrace).mockResolvedValue({
      ...diagnosticTrace,
      items: [{ ...diagnosticTrace.items[0], state: 'running' }],
    });
    vi.mocked(provider.getStatistics).mockImplementation(async (sessionId) => {
      if (sessionId === 'child-a' && childReads++ === 0)
        throw new Error('Transient');
      return { ...diagnosticStats, sessionId };
    });
    await render();
    await selectTab('Child agents');
    vi.useFakeTimers();
    const own = [
      ...document.querySelectorAll<HTMLButtonElement>('button'),
    ].find((button) => button.textContent === 'View own usage')!;
    await act(async () => own.click());
    expect(document.body.textContent).toContain('Could not read diagnostics');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(childReads).toBe(2);
    expect(document.body.textContent).not.toContain(
      'Could not read diagnostics',
    );
  });

  // 【補足】子の呼び出しツリーは展開操作時に初めて取得し（遅延読み込み）、その前に祖先（s1）の権限確認を行うことを検証。
  it('expands verified child sessions lazily and checks ancestors before reading descendants', async () => {
    vi.mocked(provider.getStatistics).mockImplementation(async (sessionId) => ({
      ...diagnosticStats,
      sessionId,
    }));
    vi.mocked(provider.listAgentTrace).mockImplementation(async (sessionId) =>
      sessionId === 's1'
        ? diagnosticTrace
        : {
            ...diagnosticTrace,
            sessionId,
            items: [
              {
                ...diagnosticTrace.items[0],
                taskId: 'nested',
                childSessionId: 'child-b',
                description: 'Nested invocation',
              },
            ],
          },
    );
    await render();
    await selectTab('Child agents');
    expect(provider.listAgentTrace).not.toHaveBeenCalledWith(
      'child-a',
      expect.anything(),
    );
    const expand = [
      ...document.querySelectorAll<HTMLButtonElement>('button'),
    ].find((button) => button.textContent === 'Expand calls')!;
    await act(async () => expand.click());
    expect(provider.getStatistics).toHaveBeenCalledWith(
      's1',
      expect.anything(),
    );
    expect(provider.listAgentTrace).toHaveBeenCalledWith(
      'child-a',
      expect.objectContaining({ limit: 20 }),
    );
    expect(document.body.textContent).toContain('Nested invocation');
    expect(document.querySelectorAll('[role="treeitem"]')).toHaveLength(2);
  });

  // 【補足】initialTab="statistics" で開くと、Context の取得を行わずに統計だけを読み込むことを検証（不要な API 呼び出しの回避）。
  it('opens directly on initialTab="statistics" without reading context usage first', async () => {
    await act(async () =>
      root.render(
        <I18nProvider language="en">
          <ManagedDiagnosticsPanel
            provider={provider}
            sessionId="s1"
            clientId="actor"
            running={false}
            initialTab="statistics"
            onClose={vi.fn()}
            restoreFocus={vi.fn()}
            onOpenChild={onOpenChild}
          />
        </I18nProvider>,
      ),
    );
    expect(provider.getStatistics).toHaveBeenCalledTimes(1);
    expect(provider.getContextUsage).not.toHaveBeenCalled();
    const statsTab = [
      ...document.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
    ].find((tab) => tab.textContent === 'Statistics');
    expect(statsTab?.getAttribute('aria-selected')).toBe('true');
    expect(document.body.textContent).toContain('110');
  });
});
