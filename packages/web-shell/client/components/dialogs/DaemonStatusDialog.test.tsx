// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DaemonMetricsSeriesBucket } from '@qwen-code/web-shell/daemon-react-sdk';
import { I18nProvider } from '../../i18n';
import { getDaemonToken, persistDaemonToken } from '../../config/daemon';

import { DaemonAvailabilityContext } from '../../daemon/availability-context.js';
import { offlineDaemon } from '../../daemon/availability.test-fixtures.js';

// 【補足】このファイルの役割: デーモン（qwen serve のバックエンドプロセス）の状態ダッシュボード
// DaemonStatusDialog と、設定画面の接続欄 DaemonConnectionsSettings（./DaemonStatusDialog.tsx。
// App.tsx の「ステータス」パネルと設定画面から使われる）の単体テスト。
// daemon-react-sdk の useStatusReport（summary = 軽量・ポーリング / full = 重い詳細）を
// モックし、主に次を検証する:
//   - デーモン停止時の表示と接続修復フォーム、Usage タブ用データの事前取得
//   - 接続フォーム: 混在コンテンツ拒否、接続先の追加・切替・削除、不正アドレス、
//     同一接続先でのトークン検証プローブ（/capabilities への fetch）と失敗時に既存トークンを守ること、
//     プローブ中に入力変更・パネルを閉じた場合の破棄（AbortController と所有権ガード）
//   - 概要タブ（状態バッジ、課題一覧、各種カード）、Metrics タブ（時系列チャート）、
//     診断タブ（セッション・ワークスペース診断・認証）、i18n、ポーリングと手動更新
// fetch は vi.stubGlobal で差し替え、タイマーは vi.useFakeTimers で制御している。

// 【補足】React の act() をテスト環境内として扱わせるフラグ（無いと act 警告が出る）。
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// 【補足】detail=summary のステータスレポートのテスト用データ。デーモンの基本情報（pid・稼働時間・
// バージョン）、セキュリティ設定、各種上限値（limits）、機能フラグ（capabilities）、
// ランタイム状態（セッション数・保留中の権限要求・トランスポート・レート制限・メモリ）を含む。
// status: 'warning' と issues 1 件（権限要求の応答待ち）で、警告状態の表示を確認する。
const summaryReport = {
  v: 1,
  detail: 'summary',
  generatedAt: '2026-07-03T08:00:00.000Z',
  status: 'warning',
  issues: [
    {
      code: 'pending_permissions',
      severity: 'warning',
      message: '2 permission requests are waiting for a client response',
    },
  ],
  daemon: {
    pid: 4242,
    uptimeMs: 3_723_000,
    mode: 'http-bridge',
    workspaceCwd: '/work/demo',
    qwenCodeVersion: '0.9.0',
  },
  security: {
    tokenConfigured: true,
    requireAuth: false,
    loopbackBind: true,
    allowOriginConfigured: false,
    allowOriginMode: 'default',
    sessionShellCommandEnabled: false,
  },
  limits: {
    maxSessions: 8,
    maxPendingPromptsPerSession: 5,
    listenerMaxConnections: null,
    eventRingSize: 1024,
    eventRingMaxBytes: 8 * 1024 * 1024,
    promptDeadlineMs: 120_000,
    writerIdleTimeoutMs: null,
    channelIdleTimeoutMs: 60_000,
    sessionIdleTimeoutMs: 300_000,
    acpConnectionCap: null,
  },
  capabilities: {
    protocolVersions: { serve: 1 },
    features: ['daemon_status', 'session_events'],
  },
  runtime: {
    sessions: { active: 3 },
    permissions: { pending: 2, policy: 'vote' },
    channel: { live: true },
    channelWorker: { enabled: false, state: 'disabled', channels: [] },
    transport: {
      restSseActive: 1,
      acp: {
        enabled: true,
        connections: 2,
        connectionStreams: 2,
        sessionStreams: 1,
        sseStreams: 1,
        wsStreams: 0,
        pendingClientRequests: 0,
      },
    },
    // Real daemon rate-limit tiers (RateLimitTier = prompt | mutation | read).
    // （訳）実際のデーモンのレート制限の階層（RateLimitTier = prompt | mutation | read）。
    rateLimit: {
      enabled: true,
      rejectedSinceStart: { prompt: 37, mutation: 3, read: 1 },
    },
    process: {
      rss: 200 * 1024 * 1024,
      heapTotal: 80 * 1024 * 1024,
      heapUsed: 50 * 1024 * 1024,
    },
  },
};

// 【補足】detail=full のレポート。summary をスプレッドで引き継ぎ、full セクション
// （セッションごとの詳細、ACP 接続、ワークスペース診断 mcp/preflight、認証情報）を追加する。
const fullReport = {
  ...summaryReport,
  detail: 'full',
  // The daemon rolls workspace/preflight problems into status + issues only for
  // detail=full, so the full report is strictly more severe than the summary.
  // （訳）デーモンはワークスペース／preflight の問題を detail=full のときだけ status と issues に
  // 反映するので、full のレポートは summary より厳密に深刻度が高い（ここでは error）。
  status: 'error',
  issues: [
    ...summaryReport.issues,
    {
      code: 'preflight_error',
      severity: 'error',
      section: 'workspace.preflight',
      message: 'preflight failed: node version too old',
    },
  ],
  full: {
    sessions: [
      {
        sessionId: 'sess-1',
        workspaceCwd: '/work/demo',
        createdAt: '2026-07-03T07:00:00.000Z',
        displayName: 'My session',
        clientCount: 2,
        subscriberCount: 1,
        attachCount: 1,
        pendingPromptCount: 1,
        pendingPermissionCount: 2,
        hasActivePrompt: true,
        lastEventId: 42,
        eventRingCount: 0,
        eventRingBytes: 0,
        eventRingEvictedEvents: 0,
        eventRingEvictedBytes: 0,
        availableCommandsSnapshotBytes: 0,
      },
    ],
    acpConnections: [{ connectionId: 'conn-1' }],
    workspace: {
      mcp: {
        status: 'ok',
        durationMs: 12,
        summary: { servers: 2, connected: 2 },
      },
      preflight: {
        status: 'error',
        durationMs: 30,
        error: { kind: 'error', message: 'preflight exploded' },
      },
    },
    auth: {
      supportedDeviceFlowProviders: ['qwen'],
      pendingDeviceFlowCount: 0,
    },
  },
};

// A full metrics bucket (typed, so a dropped field is a compile error) for the
// Metrics-tab tests.
// （訳）Metrics タブのテスト用の、全項目がそろったメトリクスのバケット（型付きなので、
// フィールドが抜け落ちるとコンパイルエラーになる）。
// 【補足】t はバケットの時刻。1 バケット = 一定時間ごとの集計値（リクエスト数、レイテンシ、
// CPU、メモリ、イベントループ遅延、接続数、トークン数など）。
function makeBucket(t: number): DaemonMetricsSeriesBucket {
  return {
    t,
    activeSessions: 1,
    activePrompts: 0,
    queuedPrompts: 0,
    requests: 5,
    errors: 0,
    latencyP50Ms: 2,
    latencyP95Ms: 8,
    promptsCompleted: 0,
    promptQueueWaitP95Ms: 0,
    promptDurationP95Ms: 0,
    llmApiP50Ms: 0,
    llmApiP95Ms: 0,
    llmApiErrors: 0,
    llmApiRetries: 0,
    cpuPercent: 1,
    rssBytes: 200 * 1024 * 1024,
    heapUsedBytes: 50 * 1024 * 1024,
    eventLoopLagP99Ms: 3,
    pipeInBytes: 0,
    pipeOutBytes: 0,
    sseConnections: 1,
    wsConnections: 0,
    acpConnections: 2,
    rateLimitRejected: 0,
    tokensIn: 0,
    tokensOut: 0,
    childCpuPercent: 0,
    childRssBytes: 0,
  };
}

// 【補足】summary に count 個のメトリクス系列（5 秒間隔のバケット）を足したレポートを作る。
function summaryWithSeries(count: number) {
  const series = Array.from({ length: count }, (_, i) =>
    makeBucket(1000 + i * 5000),
  );
  return {
    ...summaryReport,
    runtime: { ...summaryReport.runtime, metrics: { series } },
  };
}

// 【補足】モックの useStatusReport が返す状態（レポート・読み込み中・エラー）。
// summary 用と full 用を別々に持ち、テストごとに書き換える。
type HookState = {
  report: unknown;
  loading: boolean;
  error: Error | undefined;
};

// 【補足】モック関連の状態: summaryReload/fullReload は手動更新・ポーリングで呼ばれる再取得関数、
// seenDetails/seenAutoLoads はフックに渡されたオプションの記録、usagePrefetch は Usage タブ用の
// 事前読み込み（loadUsageDashboard）、workspaceState は接続先 URL と接続状態。
const summaryReload = vi.fn(async () => undefined);
const fullReload = vi.fn(async () => undefined);
let summaryState: HookState = {
  report: summaryReport,
  loading: false,
  error: undefined,
};
let fullState: HookState = {
  report: fullReport,
  loading: false,
  error: undefined,
};
const seenDetails: Array<string | undefined> = [];
const seenAutoLoads: Array<boolean | undefined> = [];
const usagePrefetch = vi.fn(async () => undefined);
const workspaceActionsState = {
  loadUsageDashboard: usagePrefetch,
};
const workspaceState = {
  baseUrl: 'http://localhost:4170',
  status: 'connected' as const,
};

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => workspaceState,
  useWorkspaceActions: () => workspaceActionsState,
  // The Usage tab mounts UsageDashboardTab, which calls useUsageDashboard; a
  // missing mock would throw into the tab's ErrorBoundary on tab-switch.
  // （訳）Usage タブは UsageDashboardTab をマウントし、それが useUsageDashboard を呼ぶ。
  // このモックが無いと、タブ切替時に例外がタブの ErrorBoundary へ投げられてしまう。
  useUsageDashboard: () => ({
    dashboard: undefined,
    loading: false,
    error: undefined,
    reload: vi.fn(async () => undefined),
  }),
  // 【補足】detail='full' なら full 用の状態を、それ以外は summary 用を返す。呼ばれるたびに
  // detail と autoLoad を記録し、テストからどの種類が要求されたかを確認できるようにする。
  useStatusReport: (options: { autoLoad?: boolean; detail?: string } = {}) => {
    seenDetails.push(options.detail);
    seenAutoLoads.push(options.autoLoad);
    if (options.detail === 'full') {
      return { ...fullState, data: fullState.report, reload: fullReload };
    }
    return {
      ...summaryState,
      data: summaryState.report,
      reload: summaryReload,
    };
  },
}));

// 【補足】リモートアクセス設定カードはこのテストの対象外なので、何も描画しないスタブにする。
vi.mock('../RemoteAccessSettingsCard', () => ({
  RemoteAccessSettingsCard: () => null,
}));

// 【補足】モック登録後に動的 import（トップレベル await）して、モック済み依存で読み込む。
const { DaemonConnectionsSettings, DaemonStatusDialog } = await import(
  './DaemonStatusDialog'
);
const { StandaloneContext } = await import('../../config/standalone');

let container: HTMLDivElement | null = null;
let root: Root | null = null;

// 【補足】DaemonStatusDialog を描画する。standalone=true はスタンドアロン版 Web Shell
// （接続先を自分で選べる形態）を表し、その場合だけ接続先の入力フォームが出る。
// availability を渡すとデーモン到達性（停止中など）をコンテキストで注入できる。
function mount(
  language: 'en' | 'zh-CN' = 'en',
  onChangeTarget?: (daemonOrigin: string, token?: string) => void,
  standalone = true,
  availability?: ReturnType<typeof offlineDaemon>['availability'],
) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <DaemonAvailabilityContext.Provider value={availability}>
        <StandaloneContext.Provider value={standalone}>
          <I18nProvider language={language}>
            <DaemonStatusDialog onChangeTarget={onChangeTarget} />
          </I18nProvider>
        </StandaloneContext.Provider>
      </DaemonAvailabilityContext.Provider>,
    );
  });
}

// 【補足】設定画面向けの DaemonConnectionsSettings（接続カードのみ）を描画する。
function mountConnections(
  onAddConnection?: (daemonOrigin: string, token?: string) => boolean | void,
): void {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <StandaloneContext.Provider value>
        <I18nProvider language="en">
          <DaemonConnectionsSettings onAddConnection={onAddConnection} />
        </I18nProvider>
      </StandaloneContext.Provider>,
    );
  });
}

// The toolbar status badge is the first span whose text is a level label; it
// renders before the issues card, so `find` returns the top badge.
// （訳）ツールバーの状態バッジは、テキストがレベル名（OK/Warning/Error）である最初の span である。
// 課題カードより前に描画されるので、`find` は一番上のバッジを返す。
function topBadgeText(): string | undefined {
  return Array.from(container!.querySelectorAll('span'))
    .map((s) => s.textContent?.trim() ?? '')
    .find(
      (label) => label === 'OK' || label === 'Warning' || label === 'Error',
    );
}

// Diagnostics (sessions / workspace / auth) live under their own tab now;
// reveal it before asserting on that content.
// （訳）診断情報（セッション／ワークスペース／認証）は現在は専用のタブにあるので、
// その内容を検証する前にタブを開いておく。
function openDiagnostics(): void {
  // Diagnostics is the last tab; match by role so this works in any locale
  // (the label is "Diagnostics" / "诊断").
  // （訳）診断は最後のタブ。どのロケールでも動くよう、ラベルではなく role で探す
  // （ラベルは "Diagnostics" / "诊断"）。
  const tabs = container!.querySelectorAll('[role="tab"]');
  const btn = tabs[tabs.length - 1];
  if (!btn) throw new Error('Diagnostics tab not found');
  act(() => {
    btn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

// 【補足】各テスト前に、保存済み接続先・トークン（localStorage/sessionStorage）とモック状態を初期化する。
// mockReset() は実装まで消すので、直後に mockImplementation で既定動作を入れ直している。
beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  summaryState = { report: summaryReport, loading: false, error: undefined };
  fullState = { report: fullReport, loading: false, error: undefined };
  seenDetails.length = 0;
  seenAutoLoads.length = 0;
  summaryReload.mockReset();
  summaryReload.mockImplementation(async () => undefined);
  fullReload.mockReset();
  fullReload.mockImplementation(async () => undefined);
  usagePrefetch.mockReset();
  usagePrefetch.mockImplementation(async () => undefined);
});

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  vi.useRealTimers();
});

describe('DaemonStatusDialog', () => {
  // 【補足】デーモン停止中は、キャッシュ済みレポートの有無（cached=false/true）にかかわらず
  // 停止メッセージ（zh-CN の「无法连接服务。」）と接続修復用フォームを表示することを検証する。
  // it.each は同じテストを引数違いで繰り返す（JUnit の @ParameterizedTest に相当）。
  it.each([false, true])(
    'shows outage and connection repair (cached=%s)',
    async (cached) => {
      const report = cached ? summaryReport : undefined;
      const { availability } = offlineDaemon();
      try {
        await availability.check(true);
        summaryState.report = report;
        fullState.report = undefined;
        mount('zh-CN', undefined, true, availability);
        expect(container!.textContent).toContain('无法连接服务。');
        expect(container!.querySelector('form')).not.toBeNull();
      } finally {
        availability.dispose();
      }
    },
  );

  // 【補足】設定画面の接続欄（connectionsOnly）ではステータスレポートを autoLoad しない
  // （[false, false] = summary/full とも無効）、15 秒経ってもポーリング・事前取得をしないことを検証する。
  // 不要な通信を避けるため。
  it('does not load status reports for the Connections settings page', () => {
    vi.useFakeTimers();
    mountConnections();

    expect(seenAutoLoads).toEqual([false, false]);
    act(() => vi.advanceTimersByTime(15_000));
    expect(summaryReload).not.toHaveBeenCalled();
    expect(fullReload).not.toHaveBeenCalled();
    expect(usagePrefetch).not.toHaveBeenCalled();
  });

  // 【補足】ダイアログを開いた時点で Usage タブ用の集計を 1 回だけ事前取得し（タブを開いたときに
  // 待たせないため）、タブ切替などの再描画では再取得しないことを検証する。
  it('prefetches the usage aggregate once on open so the Usage tab is warm', () => {
    mount();

    // Fired in the background on open (range-independent server-side), before
    // the operator ever clicks the Usage tab.
    // （訳）開いた時点でバックグラウンドで実行される（サーバー側では期間に依存しない）。
    // 操作者が Usage タブをクリックするより前に行われる。
    expect(usagePrefetch).toHaveBeenCalledTimes(1);
    expect(usagePrefetch).toHaveBeenCalledWith({ range: 'today' });

    // A real re-render (switching tabs) must not re-fire it: the effect deps
    // are stable for the life of the connection target.
    // （訳）実際の再描画（タブ切替）で再実行されてはならない: effect の依存配列は
    // 接続先が変わらない限り安定している。
    const tabs = container!.querySelectorAll('[role="tab"]');
    act(() => {
      tabs[1]!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(usagePrefetch).toHaveBeenCalledTimes(1);
  });

  // 【補足】デーモン停止中は Usage の事前取得を行わないことを検証する。
  it('does not prefetch usage while the daemon is unavailable', async () => {
    const { availability } = offlineDaemon();
    try {
      await availability.check(true);
      mount('en', undefined, true, availability);
      expect(usagePrefetch).not.toHaveBeenCalled();
    } finally {
      availability.dispose();
    }
  });

  // 【補足】事前取得が失敗しても未処理の Promise reject にならず、ダイアログが表示され続けることを検証する。
  it('swallows a prefetch rejection so it never becomes an unhandled error', async () => {
    usagePrefetch.mockRejectedValueOnce(new Error('usage load failed'));
    mount();
    expect(usagePrefetch).toHaveBeenCalledTimes(1);
    // Let the rejected prefetch settle; the effect's .catch must absorb it.
    // Without the .catch this is an unhandled rejection, which fails the run
    // on Linux (dangerouslyIgnoreUnhandledErrors is false there).
    //
    // 日本語
    // reject された事前取得を確定させる。effect の .catch がそれを吸収しなければならない。
    // .catch が無いと未処理の Promise reject になり、Linux 上ではテスト実行が失敗する
    // （そこでは dangerouslyIgnoreUnhandledErrors が false のため）。
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(container!.querySelectorAll('[role="tab"]').length).toBeGreaterThan(
      0,
    );
  });

  // 【補足】HTTPS のページから HTTP のデーモンへ接続しようとした場合（混在コンテンツ: ブラウザが
  // ブロックする）、トークンを渡して切り替える前に拒否し、エラーと「リモート接続を許可」の案内を出し、
  // 接続先も保存しないことを検証する。window.location を一時的に https の URL に差し替えている。
  it('rejects a mixed-content target before passing its token to navigation', () => {
    const originalLocation = Object.getOwnPropertyDescriptor(
      window,
      'location',
    )!;
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: new URL('https://shell.example/'),
    });
    const onAddConnection = vi.fn();
    try {
      mountConnections(onAddConnection);
      const address = container!.querySelector<HTMLInputElement>(
        '#daemon-connection-address',
      )!;
      act(() => {
        Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          'value',
        )!.set!.call(address, 'http://remote.example:4173');
        address.dispatchEvent(new Event('input', { bubbles: true }));
      });
      const token = typeToken('secret');
      act(() => {
        token
          .closest('form')!
          .dispatchEvent(
            new Event('submit', { bubbles: true, cancelable: true }),
          );
      });
      expect(onAddConnection).not.toHaveBeenCalled();
      expect(container!.querySelector('[role="alert"]')!.textContent).toContain(
        'HTTPS page cannot connect',
      );
      expect(container!.textContent).toContain('Allow remote connections');
      expect(window.localStorage.getItem('qwen-remote-connections')).toBeNull();
    } finally {
      Object.defineProperty(window, 'location', originalLocation);
    }
  });

  // 【補足】設定画面の接続欄で新しいリモートを送信すると onAddConnection(オリジン, トークン) を呼び、
  // 現在の接続先は置き換えない（フォームは「Add connection」のまま）ことを検証する。
  it('adds a new remote origin without replacing the current target', () => {
    const onAddConnection = vi.fn(() => true);
    mountConnections(onAddConnection);
    const address = container!.querySelector<HTMLInputElement>(
      '#daemon-connection-address',
    )!;
    const token = container!.querySelector<HTMLInputElement>(
      '#daemon-connection-token',
    )!;

    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(address, 'https://remote.example');
      address.dispatchEvent(new Event('input', { bubbles: true }));
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(token, 'secret');
      token.dispatchEvent(new Event('input', { bubbles: true }));
      container!
        .querySelector('form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
    });

    expect(onAddConnection).toHaveBeenCalledWith(
      'https://remote.example',
      'secret',
    );
    expect(container!.textContent).toContain('Add connection');
  });

  // 【補足】localStorage（'qwen-remote-connections'）に保存済みの接続先が一覧表示され、
  // クリックで切り替え（onChangeTarget）、「Forget」ボタンで一覧と保存内容から削除されることを検証する。
  it('lists, switches, and forgets connected computers', () => {
    window.localStorage.setItem(
      'qwen-remote-connections',
      JSON.stringify(['https://remote.example:4170']),
    );
    const onChangeTarget = vi.fn();
    mount('en', onChangeTarget);

    const connection = container!.querySelector<HTMLButtonElement>(
      'button[title="https://remote.example:4170"]',
    )!;
    expect(connection.textContent).toContain('remote.example:4170');
    act(() => connection.click());
    expect(onChangeTarget).toHaveBeenCalledWith(
      'https://remote.example:4170',
      undefined,
    );

    act(() => {
      container!
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Forget https://remote.example:4170"]',
        )!
        .click();
    });
    expect(container!.textContent).not.toContain('remote.example:4170');
    expect(
      JSON.parse(
        window.localStorage.getItem('qwen-remote-connections') || 'null',
      ),
    ).toEqual([]);
  });

  // 【補足】現在の接続先と接続状態が表示され、別の接続先を入力して送信すると末尾の "/" を
  // 正規化したオリジンとトークンで onChangeTarget が呼ばれることを検証する。
  // さらにアドレス欄を書き換えるとトークン欄がクリアされる（別ホストへトークンを流用しないため）。
  it('shows and switches the daemon connection target', () => {
    const onChangeTarget = vi.fn();
    mount('en', onChangeTarget);
    expect(container!.textContent).toContain('http://localhost:4170');
    expect(container!.textContent).toContain('Connected');
    const address = container!.querySelector<HTMLInputElement>(
      '#daemon-connection-address',
    )!;
    const token = container!.querySelector<HTMLInputElement>(
      '#daemon-connection-token',
    )!;
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(address, 'https://remote.example:4170/');
      address.dispatchEvent(new Event('input', { bubbles: true }));
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(token, 'remote-token');
      token.dispatchEvent(new Event('input', { bubbles: true }));
    });
    act(() => {
      address
        .closest('form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
    });
    expect(onChangeTarget).toHaveBeenCalledWith(
      'https://remote.example:4170',
      'remote-token',
    );
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(address, 'https://another.example:4170/');
      address.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(token.value).toBe('');
  });

  // A switch whose credential cannot ride along is refused, and the operator
  // has to be told: the shell would otherwise stay put while the form read as
  // if the target had changed.
  // （訳）認証情報を一緒に持ち運べない切り替えは拒否され、操作者にそれを伝えなければならない:
  // 伝えないと、画面は元の接続先のままなのに、フォームは接続先が変わったかのように見えてしまう。
  // 【補足】onChangeTarget が false を返すことで「拒否された」ことを表す。
  it('reports a refused target switch', () => {
    const onChangeTarget = vi.fn(() => false);
    mount('en', onChangeTarget);
    const address = container!.querySelector<HTMLInputElement>(
      '#daemon-connection-address',
    )!;
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(address, 'https://remote.example:4170/');
      address.dispatchEvent(new Event('input', { bubbles: true }));
    });
    act(() => {
      address
        .closest('form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
    });
    expect(onChangeTarget).toHaveBeenCalledWith(
      'https://remote.example:4170',
      undefined,
    );
    expect(container!.querySelector('[role="alert"]')!.textContent).toContain(
      'could not be carried',
    );
  });

  // 【補足】スタンドアロンでない形態（standalone=false。接続先が固定される埋め込み等）では、
  // 接続先は表示するが切替フォームは出さないことを検証する。
  it('shows the target but no switch form outside the standalone shell', () => {
    mount('en', vi.fn(), false);
    expect(container!.textContent).toContain('http://localhost:4170');
    expect(container!.querySelector('#daemon-connection-address')).toBeNull();
  });

  // An expired token or a stopped target leaves no report to render, and that
  // is exactly when the operator needs the form to re-enter a token.
  // （訳）トークンの期限切れや接続先の停止では描画するレポートが無いが、まさにそのときこそ
  // 操作者はトークンを入れ直すためのフォームを必要とする。
  // 【補足】加えて「Connection state」行が Error と表示されることも確認している。
  it('keeps the connection form when the status report fails to load', () => {
    summaryState = {
      report: undefined,
      loading: false,
      error: new Error('Unauthorized'),
    };
    fullState = {
      report: undefined,
      loading: false,
      error: new Error('Unauthorized'),
    };
    mount('en', vi.fn());
    expect(container!.textContent).toContain('Unauthorized');
    expect(
      container!.querySelector('#daemon-connection-address'),
    ).not.toBeNull();
    const stateLabel = Array.from(container!.querySelectorAll('span')).find(
      (span) => span.textContent === 'Connection state',
    );
    expect(stateLabel?.nextElementSibling?.textContent).toBe('Error');
  });

  // 【補足】http/https 以外（file:// 等）のアドレスは拒否してローカライズ済みエラーを出し、
  // 入力値はその場で直せるよう残すこと、アクセシビリティ属性（aria-invalid / aria-describedby）で
  // エラーとアドレス欄を結び付けることを検証する。
  it('keeps an invalid daemon address on the form', () => {
    const onChangeTarget = vi.fn();
    mount('en', onChangeTarget);
    const address = container!.querySelector<HTMLInputElement>(
      '#daemon-connection-address',
    )!;
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(address, 'file:///tmp/daemon');
      address.dispatchEvent(new Event('input', { bubbles: true }));
      address
        .closest('form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
    });
    const alert = container!.querySelector('[role="alert"]')!;
    expect(alert.textContent).toContain('valid HTTP or HTTPS');
    expect(onChangeTarget).not.toHaveBeenCalled();
    // The rejected string stays in the field so it can be corrected in place.
    // （訳）拒否された文字列は入力欄に残り、その場で修正できる。
    expect(address.value).toBe('file:///tmp/daemon');
    // Native constraint validation must not preempt the localized copy.
    // （訳）ブラウザ標準の制約検証（HTML5 バリデーション）がローカライズ済みの文言より先に出てはならない
    // （そのため form に noValidate を付けている）。
    expect(address.closest('form')!.noValidate).toBe(true);
    // The alert describes the address field, not the token field below it.
    // （訳）エラー表示はアドレス欄についてのものであり、その下のトークン欄のものではない
    // （DOM 上でもトークン欄より前に置かれる）。
    const formChildren = Array.from(address.closest('form')!.children);
    expect(alert.id).toBe('daemon-connection-address-error');
    expect(address.getAttribute('aria-invalid')).toBe('true');
    expect(address.getAttribute('aria-describedby')).toBe(alert.id);
    expect(formChildren.indexOf(alert)).toBeLessThan(
      formChildren.indexOf(
        container!.querySelector('#daemon-connection-token')!,
      ),
    );
  });

  // 【補足】トークン欄に値を入力するヘルパー。React 管理下の input なので、プロトタイプの
  // value セッターを直接呼んでから input イベントを送る（el.value = ... だと React が検知しない）。
  function typeToken(value: string): HTMLInputElement {
    const token = container!.querySelector<HTMLInputElement>(
      '#daemon-connection-token',
    )!;
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(token, value);
      token.dispatchEvent(new Event('input', { bubbles: true }));
    });
    return token;
  }

  // 【補足】接続フォームを送信し、非同期のプローブ開始までを act 内で処理するヘルパー。
  async function submitConnect(token: HTMLInputElement): Promise<void> {
    await act(async () => {
      token
        .closest('form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
    });
  }

  // The address field is pre-filled with the current target, so submitting a
  // typed token there must probe it before the stored credential is replaced:
  // a failed probe keeps the old token instead of navigating.
  //
  // 日本語
  // アドレス欄には現在の接続先があらかじめ入っているので、そこで入力したトークンを送信した場合は、
  // 保存済みの認証情報を置き換える前にプローブしなければならない: プローブが失敗したら
  // 画面遷移せずに古いトークンを保持する。
  // 【補足】401 / 403 / 503 のそれぞれで、/capabilities に `Authorization: Bearer <入力トークン>` で
  // 問い合わせ、切り替えず、保存済みトークン（working-token）が残り、理由別のエラー文言が出ることを確認する。
  it.each([
    [401, 'rejected'],
    [403, 'HTTP 403'],
    [503, 'did not accept'],
  ])(
    'keeps the stored credential when a same-target probe returns %i',
    async (status, message) => {
      const onChangeTarget = vi.fn();
      const fetchMock = vi.fn().mockResolvedValue({ ok: false, status });
      vi.stubGlobal('fetch', fetchMock);
      try {
        persistDaemonToken('working-token', 'http://localhost:4170');
        mount('en', onChangeTarget);
        const token = typeToken('bad-token');
        await submitConnect(token);
        expect(fetchMock).toHaveBeenCalledWith(
          'http://localhost:4170/capabilities',
          expect.anything(),
        );
        expect(
          new Headers(vi.mocked(fetch).mock.calls[0]?.[1]?.headers),
        ).toEqual(new Headers({ Authorization: 'Bearer bad-token' }));
        expect(onChangeTarget).not.toHaveBeenCalled();
        expect(getDaemonToken('http://localhost:4170')).toBe('working-token');
        expect(
          container!.querySelector('[role="alert"]')!.textContent,
        ).toContain(message);
      } finally {
        persistDaemonToken('', 'http://localhost:4170');
        vi.unstubAllGlobals();
      }
    },
  );

  // A rejection means no answer arrived — including the abort this handler
  // arms for itself — so it is conclusive, not an inconclusive probe that may
  // fall back to write-then-navigate.
  //
  // 日本語
  // reject（拒否）は応答が届かなかったことを意味する — このハンドラーが自分で仕掛けた中断（abort）も
  // 含めて。したがってそれは確定的な失敗であり、「書き込んでから遷移する」経路にフォールバックしてよい
  // 不確定なプローブ結果ではない。
  // 【補足】fetch 自体が例外（ネットワーク断）でも、保存済みトークンを守り「到達できない」と表示する。
  it('keeps the stored credential when a same-target probe gets no answer', async () => {
    const onChangeTarget = vi.fn();
    const fetchMock = vi.fn().mockRejectedValue(new Error('network down'));
    vi.stubGlobal('fetch', fetchMock);
    try {
      persistDaemonToken('working-token', 'http://localhost:4170');
      mount('en', onChangeTarget);
      const token = typeToken('typed-unvalidated');
      await submitConnect(token);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(onChangeTarget).not.toHaveBeenCalled();
      expect(getDaemonToken('http://localhost:4170')).toBe('working-token');
      expect(container!.querySelector('[role="alert"]')!.textContent).toContain(
        'browser could not reach',
      );
    } finally {
      persistDaemonToken('', 'http://localhost:4170');
      vi.unstubAllGlobals();
    }
  });

  // 【補足】プローブが応答しない場合、10 秒の自前タイムアウトで AbortSignal により中断し、
  // 切り替えずにエラー表示することを検証する。偽の fetch は signal の abort イベントで reject し、
  // vi.useFakeTimers + advanceTimersByTime(10_000) で時間経過を再現している。
  it('reports its own 10s probe timeout instead of switching anyway', async () => {
    vi.useFakeTimers();
    const onChangeTarget = vi.fn();
    const fetchMock = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () =>
            reject(new Error('The user aborted a request.')),
          );
        }),
    );
    vi.stubGlobal('fetch', fetchMock);
    try {
      persistDaemonToken('working-token', 'http://localhost:4170');
      mount('en', onChangeTarget);
      const token = typeToken('typed-unvalidated');
      await act(async () => {
        token
          .closest('form')!
          .dispatchEvent(
            new Event('submit', { bubbles: true, cancelable: true }),
          );
      });
      await act(async () => {
        vi.advanceTimersByTime(10_000);
      });
      expect(onChangeTarget).not.toHaveBeenCalled();
      expect(getDaemonToken('http://localhost:4170')).toBe('working-token');
      expect(container!.querySelector('[role="alert"]')!.textContent).toContain(
        'browser could not reach',
      );
    } finally {
      persistDaemonToken('', 'http://localhost:4170');
      vi.unstubAllGlobals();
    }
  });

  // 【補足】プローブが 200 OK を返したら、同じ接続先に新しいトークンで切り替える（onChangeTarget）ことを検証する。
  it('switches the current target once the typed token probes green', async () => {
    const onChangeTarget = vi.fn();
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    vi.stubGlobal('fetch', fetchMock);
    try {
      mount('en', onChangeTarget);
      const token = typeToken('good-token');
      await submitConnect(token);
      expect(onChangeTarget).toHaveBeenCalledWith(
        'http://localhost:4170',
        'good-token',
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  // 【補足】プローブは成功したが、トークンを保存できない（sessionStorage へのアクセスが例外を
  // 投げる＝ストレージ無効な環境）場合に「新しいトークンを適用できなかった」と表示することを検証する。
  // URL に ?daemon=... を付けて接続先を URL 由来にし、onChangeTarget を渡さない経路を通している【推測】。
  it('reports when a validated token cannot be applied to the current target', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    vi.stubGlobal('fetch', fetchMock);
    window.history.replaceState(
      null,
      '',
      '/?daemon=http%3A%2F%2Flocalhost%3A4170',
    );
    const originalStorage = window.sessionStorage;
    Object.defineProperty(window, 'sessionStorage', {
      get() {
        throw new Error('storage disabled');
      },
      configurable: true,
    });
    try {
      mount('en');
      const token = typeToken('good-token');
      await submitConnect(token);
      expect(container!.querySelector('[role="alert"]')!.textContent).toContain(
        'new token could not be applied',
      );
    } finally {
      Object.defineProperty(window, 'sessionStorage', {
        value: originalStorage,
        writable: true,
        configurable: true,
      });
      persistDaemonToken('', 'http://localhost:4170');
      window.history.replaceState(null, '', '/');
      vi.unstubAllGlobals();
    }
  });

  // A same-target probe that answers green calls onChangeTarget, which persists
  // the credential and reloads the page. Both cases below abandon the submit
  // before that answer arrives, so nothing may be written or reloaded: the
  // first destroys a freshly typed address, the second reloads a session the
  // operator already returned to when they closed the panel.
  //
  // Two stub shapes, because the fix has two mechanisms and each needs its own
  // mutation pin:
  // - signal-respecting: `abort()` rejects the fetch, so `wasAborted()` proves
  //   the request was actually torn down rather than merely ignored. Deleting
  //   the abort turns that assertion red.
  // - deferred (ignores `init.signal`): the response still lands after the probe
  //   was retired, which is exactly what the ownership guard is for. Defeating
  //   the guard turns that assertion red. A stub that ignores the signal is also
  //   how this bug survived so long — the green-path stub above resolves
  //   immediately and never observes a late landing.
  //
  // 日本語
  // 同一接続先へのプローブが成功応答すると onChangeTarget が呼ばれ、それが認証情報を保存して
  // ページを再読み込みする。以下の 2 ケースはどちらも応答が届く前に送信を放棄するので、
  // 何も書き込まれず再読み込みもされてはならない: 1 つ目は入力したばかりのアドレスを消してしまい、
  // 2 つ目は操作者がパネルを閉じてすでに戻ったセッションを再読み込みしてしまう。
  //
  // スタブの形が 2 種類あるのは、修正に 2 つの仕組みがあり、それぞれに専用の変異テスト用の
  // 固定（mutation pin: 実装を壊すと赤くなる検証）が必要だからである:
  // - signal を尊重する形: `abort()` が fetch を reject するので、`wasAborted()` によって
  //   リクエストが単に無視されたのではなく実際に破棄されたことを証明できる。abort の処理を
  //   消すとこの検証が赤くなる。
  // - 遅延型（`init.signal` を無視する）: プローブが廃棄された後でも応答が届く。これこそ
  //   所有権ガード（ownership guard）が対処するものである。ガードを無効にするとこの検証が赤くなる。
  //   signal を無視するスタブこそ、このバグが長く生き延びた理由でもある — 上の成功経路のスタブは
  //   即座に resolve するため、遅れて届く応答を一度も観測しない。
  // 【補足】戻り値: fetchMock（呼び出し確認用）、wasAborted()（中断されたか）、
  // resolveProbe()（保留中のプローブにテスト側から好きなタイミングで応答を返す）。
  function mountPendingProbe(signalRespecting: boolean) {
    let pending:
      | ((response: { ok: boolean; status: number }) => void)
      | undefined;
    let aborted = false;
    const fetchMock = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<{ ok: boolean; status: number }>((resolve, reject) => {
          pending = resolve;
          if (signalRespecting) {
            init?.signal?.addEventListener('abort', () => {
              aborted = true;
              reject(new Error('The user aborted a request.'));
            });
          }
        }),
    );
    vi.stubGlobal('fetch', fetchMock);
    return {
      fetchMock,
      wasAborted: () => aborted,
      // Resolved lazily: the executor only runs once the submit calls fetch.
      // （訳）遅延して解決する: Promise の executor は送信処理が fetch を呼んだときに初めて実行される
      // （それまで pending は未設定）。
      resolveProbe: (response: { ok: boolean; status: number }): void => {
        if (!pending) throw new Error('the probe never started');
        pending(response);
      },
    };
  }

  // 【補足】プローブ中に操作者がアドレス欄を書き換えた場合、後から成功応答が届いても
  // 切り替えずに破棄することを検証する（所有権ガード）。
  it('drops a same-target probe the operator typed over', async () => {
    const onChangeTarget = vi.fn();
    // Deferred on purpose: the answer arrives even though the probe was
    // retired, so what stops the switch is the ownership guard in `.then`. A
    // signal-respecting stub cannot reach that guard, because the retirement's
    // abort rejects the promise first and `.then` never runs.
    //
    // 日本語
    // あえて遅延型にしている: プローブが廃棄されても応答は届くので、切り替えを止めるのは
    // `.then` 内の所有権ガードである。signal を尊重するスタブではそのガードまで到達できない。
    // 廃棄時の abort が先に Promise を reject し、`.then` が実行されないためである。
    const { fetchMock, resolveProbe } = mountPendingProbe(false);
    try {
      mount('en', onChangeTarget);
      const token = typeToken('good-token');
      await submitConnect(token);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const address = container!.querySelector<HTMLInputElement>(
        '#daemon-connection-address',
      )!;
      act(() => {
        Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          'value',
        )!.set!.call(address, 'https://other-daemon.example:4170');
        address.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await act(async () => {
        resolveProbe({ ok: true, status: 200 });
      });
      expect(onChangeTarget).not.toHaveBeenCalled();
      expect(address.value).toBe('https://other-daemon.example:4170');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  // 【補足】プローブ中にアドレスを書き換えると、プローブは abort され（wasAborted）、
  // その reject による古いエラー表示（role="alert"）も出さないことを検証する。
  it('reports no stale error for a probe the operator typed over', async () => {
    const onChangeTarget = vi.fn();
    // Signal-respecting, and the dialog stays mounted: the retirement's abort
    // rejects the fetch, so the `.catch` continuation runs against a live tree.
    // Without the ownership check there it paints "the daemon did not accept
    // the connection" over an address the operator has already typed over —
    // exactly the stale error the alert assertion below forbids. The unmount
    // case cannot pin this, because `setConnectionError` on a dead tree is a
    // no-op either way.
    //
    // 日本語
    // signal を尊重するスタブで、かつダイアログはマウントされたまま: 廃棄時の abort が fetch を
    // reject するので、`.catch` の後続処理は生きているコンポーネントツリーに対して実行される。
    // そこに所有権チェックが無いと、操作者がすでに書き換えたアドレスの上に「デーモンが接続を
    // 受け付けなかった」と表示してしまう — まさに下のアラート検証が禁じている古いエラーである。
    // アンマウントのケースではこれを固定できない。死んだツリーへの `setConnectionError` は
    // どちらにせよ何もしないからである。
    const { fetchMock, wasAborted } = mountPendingProbe(true);
    try {
      mount('en', onChangeTarget);
      const token = typeToken('good-token');
      await submitConnect(token);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const address = container!.querySelector<HTMLInputElement>(
        '#daemon-connection-address',
      )!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          'value',
        )!.set!.call(address, 'https://other-daemon.example:4170');
        address.dispatchEvent(new Event('input', { bubbles: true }));
      });
      expect(wasAborted()).toBe(true);
      expect(onChangeTarget).not.toHaveBeenCalled();
      expect(container!.querySelector('[role="alert"]')).toBeNull();
      expect(address.value).toBe('https://other-daemon.example:4170');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  // 【補足】プローブ中にパネルを閉じる（アンマウント）と、クリーンアップで fetch を abort し、
  // それでも応答がすり抜けて届いた場合も切り替え（＝ページ再読み込み）をしないことを検証する。
  it('aborts a same-target probe when the panel closes', async () => {
    const onChangeTarget = vi.fn();
    const { fetchMock, wasAborted, resolveProbe } = mountPendingProbe(true);
    try {
      mount('en', onChangeTarget);
      const token = typeToken('good-token');
      await submitConnect(token);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(wasAborted()).toBe(false);
      // The parent mounts the dialog only while the panel is open, so closing
      // it unmounts this component with the fetch still in flight.
      // （訳）親はパネルが開いている間だけダイアログをマウントするので、閉じると fetch が
      // 実行中のままこのコンポーネントがアンマウントされる。
      act(() => root!.unmount());
      expect(wasAborted()).toBe(true);
      // And if an answer slips through anyway, it still must not switch.
      // （訳）それでも応答がすり抜けて届いた場合も、切り替えてはならない。
      await act(async () => {
        resolveProbe({ ok: true, status: 200 });
      });
      expect(onChangeTarget).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  // 【補足】概要タブ: summary 由来のライブな値（課題メッセージ、バージョン、pid、ワークスペース、
  // 稼働時間 3_723_000ms → "1h 2m 3s"、機能フラグ、レート制限拒否の合計）を表示し、
  // 状態バッジは full の集約結果（Error）を使うことを検証する。
  it('renders live summary counters with the full-detail rollup badge', () => {
    mount();
    const text = container!.textContent ?? '';
    // Live counters come from the summary response.
    // （訳）ライブなカウンター類は summary のレスポンスから来る。
    expect(text).toContain(
      '2 permission requests are waiting for a client response',
    );
    expect(text).toContain('0.9.0');
    expect(text).toContain('4242');
    expect(text).toContain('/work/demo');
    expect(text).toContain('1h 2m 3s');
    expect(text).toContain('daemon_status');
    // rate-limit rejects are summed across tiers (37 + 4)
    // （訳）レート制限による拒否数は階層をまたいで合計される（37 + 4。4 は mutation 3 + read 1）
    expect(text).toContain('41');
    // The badge + issues reflect the full rollup (error + preflight), not the
    // summary (warning) — otherwise the dialog would read "OK/Warning" while a
    // loaded full diagnostic is failing.
    // （訳）バッジと課題一覧は summary（warning）ではなく full の集約結果（error + preflight）を反映する。
    // さもないと、読み込み済みの full 診断が失敗しているのにダイアログは「OK/Warning」と表示してしまう。
    expect(topBadgeText()).toBe('Error');
    expect(text).toContain('preflight failed: node version too old');
  });

  // 【補足】診断タブのワークスペース診断セクションの状態バッジが、通信上の生の値
  // （'unavailable'）ではなく翻訳済みの文言（zh-CN の「不可用」）で表示されることを検証する。
  it('translates workspace section status badges, including "unavailable"', () => {
    fullState = {
      report: {
        ...fullReport,
        full: {
          ...fullReport.full,
          workspace: {
            preflight: {
              status: 'unavailable',
              durationMs: 5,
              error: { kind: 'timeout', message: 'timed out' },
            },
          },
        },
      },
      loading: false,
      error: undefined,
    };
    mount('zh-CN');
    openDiagnostics();
    const text = container!.textContent ?? '';
    // The section badge is translated ("不可用"), not the raw wire value.
    // （訳）セクションのバッジは通信上の生の値ではなく、翻訳済み（「不可用」）で表示される。
    expect(text).toContain('不可用');
    expect(text).not.toContain('unavailable');
  });

  // 【補足】開いた時点で summary と full の両方を要求し、利用者向けの Summary/Full 切替ボタンは
  // 無いこと、full の内容（セッション・ワークスペース診断）は診断タブを開いたときだけ描画されることを検証する。
  it('fetches both summary and full detail; diagnostics live under the Diagnostics tab', () => {
    mount();
    // Both detail levels are requested up front; there is no user-facing
    // summary/full switch to reason about (the tabs are Overview / Metrics /
    // Diagnostics, not a detail selector).
    // （訳）両方の詳細レベルを最初から要求する。利用者が summary/full の切替を意識する必要はない
    // （タブは Overview / Metrics / Diagnostics であり、詳細度の選択ではない）。
    expect(seenDetails).toContain('summary');
    expect(seenDetails).toContain('full');
    const buttonLabels = Array.from(container!.querySelectorAll('button')).map(
      (el) => el.textContent,
    );
    expect(buttonLabels).not.toContain('Summary');
    expect(buttonLabels).not.toContain('Full');
    // Diagnostics content is on its own tab — the default (Overview) panel does
    // not render it, so the full report is fetched but parked until the tab is
    // opened.
    // （訳）診断の内容は専用のタブにある — 既定の（Overview）パネルはそれを描画しないので、
    // full レポートは取得されるが、タブが開かれるまで保留される。
    expect(container!.textContent ?? '').not.toContain('Workspace Diagnostics');
    openDiagnostics();
    // Now the detail sections render.
    // （訳）ここで詳細セクションが描画される。
    const text = container!.textContent ?? '';
    expect(text).toContain('My session');
    expect(text).toContain('preflight exploded');
    expect(text).toContain('Workspace Diagnostics');
    // A healthy workspace section renders its name, translated status, and
    // summary chips.
    // （訳）正常なワークスペースセクションは、名前・翻訳済みの状態・要約チップを描画する。
    expect(text).toContain('mcp');
    expect(text).toContain('OK');
    expect(text).toContain('servers: 2');
  });

  // 【補足】Metrics タブ: メトリクス系列からチャートカード群（12 個以上の SvgLineChart）を描画し、
  // タブパネルは排他的で Overview の内容が消えることを検証する。
  it('renders charts on the Metrics tab from the series and hides Overview', () => {
    summaryState = {
      report: summaryWithSeries(2),
      loading: false,
      error: undefined,
    };
    mount();
    // Overview is the default tab.
    // （訳）既定のタブは Overview。
    expect(container!.textContent ?? '').toContain('4242'); // pid (Overview) （Overview に出る pid）
    const metricsTab = container!.querySelector('#daemon-tab-metrics')!;
    act(() => {
      metricsTab.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const text = container!.textContent ?? '';
    // Chart cards render (spot-check i18n'd titles across the set)...
    // （訳）チャートカードが描画される（i18n 済みのタイトルをいくつか抜き取りで確認）…
    expect(text).toContain('Concurrency');
    expect(text).toContain('LLM API latency');
    expect(text).toContain('Model API health');
    expect(text).toContain('Token burn');
    // ...one SvgLineChart per card (12 charts on the Metrics tab); a floor of
    // 12 catches a regression that silently drops a chart card.
    // （訳）…カードごとに SvgLineChart が 1 つ（Metrics タブで 12 個）。下限を 12 にすることで、
    // チャートカードが黙って欠落する退行を検出できる。
    expect(
      container!.querySelectorAll('svg[role="img"]').length,
    ).toBeGreaterThanOrEqual(12);
    // ...and the panels are mutually exclusive: Overview content is gone.
    // （訳）…そしてパネルは排他的: Overview の内容は消えている。
    expect(text).not.toContain('4242');
  });

  // 【補足】メトリクス系列が無い（デーモン起動直後など）ときは「Collecting metrics」の表示になることを検証する。
  it('shows the collecting-metrics placeholder when the series is empty', () => {
    // summaryReport carries no runtime.metrics.
    // （訳）summaryReport には runtime.metrics が含まれていない。
    mount();
    const metricsTab = container!.querySelector('#daemon-tab-metrics')!;
    act(() => {
      metricsTab.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(container!.textContent ?? '').toContain('Collecting metrics');
  });

  // 【補足】凡例の値のフォーマッター（件数の短縮表記・パーセント・KB 表記）の各分岐を、
  // 大きめの値を入れたバケットで検証する。
  it('formats large legend values via the compact-count, percent, and KB branches', () => {
    const big = makeBucket(1000);
    big.requests = 15000; // formatCount ≥10k branch → "15k" （1 万以上の分岐で "15k" になる）
    big.cpuPercent = 120; // formatPercent ≥100 branch → "120%" (no decimal) （100 以上は小数なしの分岐）
    big.pipeInBytes = 5 * 1024; // formatBytes sub-MB branch → "5.0 KB" （1MB 未満の分岐で KB 表記になる）
    summaryState = {
      report: {
        ...summaryReport,
        runtime: { ...summaryReport.runtime, metrics: { series: [big] } },
      },
      loading: false,
      error: undefined,
    };
    mount();
    const metricsTab = container!.querySelector('#daemon-tab-metrics')!;
    act(() => {
      metricsTab.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const text = container!.textContent ?? '';
    expect(text).toContain('15k');
    expect(text).toContain('120%');
    expect(text).toContain('5.0 KB');
  });

  // 【補足】LLM（モデル）API のエラー数と自動リトライ数を「Model API health」カードで
  // 2 系列として描画することを検証する。
  it('charts model API errors and automatic retries on the Metrics tab', () => {
    const b = makeBucket(1000);
    b.llmApiErrors = 4;
    b.llmApiRetries = 7;
    summaryState = {
      report: {
        ...summaryReport,
        runtime: { ...summaryReport.runtime, metrics: { series: [b] } },
      },
      loading: false,
      error: undefined,
    };
    mount();
    const metricsTab = container!.querySelector('#daemon-tab-metrics')!;
    act(() => {
      metricsTab.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const text = container!.textContent ?? '';
    // The dedicated model-API-health card renders with both series legends and
    // their peak values (distinct 4 / 7 so neither collides with fixture data).
    // （訳）専用のモデル API 健全性カードが、両系列の凡例とそのピーク値付きで描画される
    // （4 / 7 という区別しやすい値にして、どちらもフィクスチャの他のデータと衝突しないようにしている）。
    expect(text).toContain('Model API health');
    expect(text).toContain('API errors');
    expect(text).toContain('Retries');
    expect(text).toContain('4');
    expect(text).toContain('7');
  });

  // 【補足】すべてのチャートカードに ⓘ ヘルプボタン（aria-label に説明文）が付き、
  // それが見出し <h3> の子ではなく兄弟要素であること（アクセシブルネームの汚染防止）、
  // 紛らわしい 2 つのチャート（モデル API エラーと HTTP Requests）の説明文が出ていることを検証する。
  it('gives every metrics chart a hover help affordance with self-explaining copy', () => {
    summaryState = {
      report: summaryWithSeries(2),
      loading: false,
      error: undefined,
    };
    mount();
    const metricsTab = container!.querySelector('#daemon-tab-metrics')!;
    act(() => {
      metricsTab.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    // One ⓘ help button per chart card; its aria-label carries the full
    // explanation to assistive tech (filter to the long help sentences so the
    // toolbar/tab buttons don't count).
    // （訳）チャートカードごとに ⓘ ヘルプボタンが 1 つあり、その aria-label が支援技術向けに説明全文を
    // 運ぶ（ツールバーやタブのボタンを数えないよう、長いヘルプ文だけに絞り込む）。
    const helpButtons = Array.from(
      container!.querySelectorAll('button[aria-label]'),
    ).filter((b) => (b.getAttribute('aria-label') ?? '').length > 20);
    expect(helpButtons.length).toBeGreaterThanOrEqual(12);
    // The ⓘ must be a SIBLING of the heading, not a child: a nested button's
    // aria-label folds the whole help sentence into the heading's accessible
    // name. No <h3> may contain a button.
    // （訳）ⓘ は見出しの子ではなく兄弟要素でなければならない: 入れ子のボタンだと、その aria-label が
    // ヘルプ文全体を見出しのアクセシブルネームに取り込んでしまう。どの <h3> もボタンを含んではならない。
    for (const h of container!.querySelectorAll('h3')) {
      expect(h.querySelector('button')).toBeNull();
    }
    // The two highest-value disambiguations render in the DOM: the model-health
    // errors-vs-retries explanation, and that the HTTP "Requests" chart is NOT
    // model calls (resolving the "two errors charts" confusion).
    // （訳）最も価値の高い 2 つの曖昧さ解消の説明が DOM に描画される: モデル健全性の「エラーとリトライの違い」の
    // 説明と、HTTP の「Requests」チャートはモデル呼び出しではないという説明（「エラーのチャートが 2 つある」
    // という混乱を解消する）。
    const text = container!.textContent ?? '';
    expect(text).toContain('Each failed attempt = 1 error');
    expect(text).toContain('NOT model calls');
    expect(
      container!.querySelector(
        'button[aria-label*="Provider-side LLM failures"]',
      ),
    ).not.toBeNull();
  });

  // 【補足】後方互換性: API 健全性のフィールドを持たない古いデーモンのバケットでも、
  // 例外を投げずにカードを描画できることを検証する。
  it('tolerates a metrics bucket from a daemon predating the API-health fields', () => {
    // Older daemon: the wire bucket omits llmApiErrors/llmApiRetries. The chart
    // must fall back to zero rather than throwing or gapping.
    // （訳）古いデーモン: 通信上のバケットに llmApiErrors/llmApiRetries が無い。チャートは例外を投げたり
    // 途切れたりせず、0 にフォールバックしなければならない。
    // 【補足】Partial<T> は全プロパティを省略可能にした型。delete で項目を消すためにキャストしている。
    const legacy = makeBucket(1000) as Partial<DaemonMetricsSeriesBucket>;
    delete legacy.llmApiErrors;
    delete legacy.llmApiRetries;
    summaryState = {
      report: {
        ...summaryReport,
        runtime: { ...summaryReport.runtime, metrics: { series: [legacy] } },
      },
      loading: false,
      error: undefined,
    };
    mount();
    const metricsTab = container!.querySelector('#daemon-tab-metrics')!;
    act(() => {
      metricsTab.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    // Renders without a crash; the card is still present.
    // （訳）クラッシュせずに描画され、カードも存在する。
    expect(container!.textContent ?? '').toContain('Model API health');
  });

  // 【補足】4 つのタブ（Overview / Usage / Metrics / Diagnostics）を矢印・Home・End キーで移動でき、
  // ローヴィング tabindex（選択中のタブだけ tabindex=0、他は -1 にして Tab キーの移動先を 1 つにする手法）
  // と aria-controls によるパネルとの紐付けが正しいことを検証する。
  it('moves between tabs with arrow / Home / End keys (roving tabindex)', () => {
    mount();
    const tabs = container!.querySelectorAll('[role="tab"]');
    expect(tabs).toHaveLength(4);
    // Overview active by default; ArrowRight advances to the next tab (Usage).
    // （訳）既定では Overview が選択されている。ArrowRight で次のタブ（Usage）へ進む。
    act(() => {
      tabs[0].dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'ArrowRight',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(tabs[1].getAttribute('aria-selected')).toBe('true');
    expect(tabs[0].getAttribute('aria-selected')).toBe('false');
    // Roving tabindex: only the active tab stays in the tab order.
    // （訳）ローヴィング tabindex: 選択中のタブだけがタブ順序（Tab キーの移動先）に残る。
    expect(tabs[1].getAttribute('tabindex')).toBe('0');
    expect(tabs[0].getAttribute('tabindex')).toBe('-1');
    // End jumps to the last tab, Home back to the first (with wrap-around via
    // the modulo also covered: ArrowLeft from the first tab would land on End).
    // （訳）End で最後のタブへ、Home で最初のタブへジャンプする（剰余による折り返しもカバーされる:
    // 最初のタブで ArrowLeft を押すと End と同じ位置に着く）。
    act(() => {
      tabs[1].dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'End',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(tabs[3].getAttribute('aria-selected')).toBe('true');
    act(() => {
      tabs[3].dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Home',
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(tabs[0].getAttribute('aria-selected')).toBe('true');
    // Each tab points at its panel for assistive tech.
    // （訳）支援技術向けに、各タブは自分のパネルを指している（aria-controls）。
    expect(tabs[0].getAttribute('aria-controls')).toBe(
      'daemon-tabpanel-overview',
    );
  });

  // 【補足】自動更新（5 秒ごとのポーリング）は軽い summary だけを再取得し、
  // 重い full は決して再取得しないことを検証する。
  it('auto-refresh reloads only the cheap summary, never the full report', async () => {
    vi.useFakeTimers();
    mount();
    expect(summaryReload).not.toHaveBeenCalled();
    // Advance one interval at a time, flushing the in-flight `.finally` between
    // ticks so the guard is clear for the next tick.
    // （訳）1 間隔ずつ時間を進め、各ティックの間で実行中の `.finally` を消化しておく。
    // これで次のティックのときに「実行中」ガードが解除されている。
    for (let tick = 1; tick <= 3; tick++) {
      await act(async () => {
        vi.advanceTimersByTime(5_000);
        await Promise.resolve();
      });
      expect(summaryReload).toHaveBeenCalledTimes(tick);
    }
    // The expensive detail path is never hit by the interval.
    // （訳）定期実行によって重い詳細取得の経路が呼ばれることはない。
    expect(fullReload).not.toHaveBeenCalled();
  });

  // 【補足】前回の summary 再取得がまだ終わっていない間はポーリングのティックを飛ばす
  // （リクエストを重ねない）ことを検証する。release() で 1 回目の再取得を任意のタイミングで完了させる。
  it('skips a poll tick while the previous summary reload is still in flight', async () => {
    vi.useFakeTimers();
    let release: () => void = () => {};
    summaryReload.mockImplementationOnce(
      () =>
        new Promise<undefined>((resolve) => {
          release = () => resolve(undefined);
        }),
    );
    mount();
    await act(async () => {
      vi.advanceTimersByTime(5_000);
      await Promise.resolve();
    });
    expect(summaryReload).toHaveBeenCalledTimes(1); // first tick, still pending （最初のティック。まだ保留中）
    await act(async () => {
      vi.advanceTimersByTime(5_000);
      await Promise.resolve();
    });
    expect(summaryReload).toHaveBeenCalledTimes(1); // coalesced away while pending （保留中なのでまとめられ、呼ばれない）
    await act(async () => {
      release();
      await Promise.resolve();
    });
    await act(async () => {
      vi.advanceTimersByTime(5_000);
      await Promise.resolve();
    });
    expect(summaryReload).toHaveBeenCalledTimes(2); // fires again once free （空いたら再び実行される）
  });

  // 【補足】ブラウザのタブがバックグラウンド（document.hidden === true）の間はポーリングしない
  // （無駄な通信と負荷を避ける）こと、前面に戻れば再開することを検証する。
  // jsdom の document.hidden は読み取り専用なので defineProperty で getter を差し替えている。
  it('does not poll while the tab is backgrounded', async () => {
    vi.useFakeTimers();
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      get: () => true,
    });
    mount();
    await act(async () => {
      vi.advanceTimersByTime(15_000);
      await Promise.resolve();
    });
    expect(summaryReload).not.toHaveBeenCalled();
    // Bring the tab back to the foreground; polling resumes.
    // （訳）タブを前面に戻すと、ポーリングが再開する。
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      get: () => false,
    });
    await act(async () => {
      vi.advanceTimersByTime(5_000);
      await Promise.resolve();
    });
    expect(summaryReload).toHaveBeenCalledTimes(1);
    Reflect.deleteProperty(document, 'hidden');
  });

  // 【補足】「Refresh」ボタン（手動更新）では summary と full の両方を再取得することを検証する。
  it('manual refresh reloads both summary and full', () => {
    mount();
    const refreshButton = Array.from(
      container!.querySelectorAll('button'),
    ).find((el) => el.textContent === 'Refresh');
    expect(refreshButton).toBeDefined();
    act(() => {
      refreshButton!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(summaryReload).toHaveBeenCalledTimes(1);
    expect(fullReload).toHaveBeenCalledTimes(1);
  });

  // 【補足】アンマウント後はタイマーが解除され、時間が進んでも再取得しないこと（リーク防止）を検証する。
  it('stops refreshing after unmount', () => {
    vi.useFakeTimers();
    mount();
    act(() => root!.unmount());
    act(() => {
      vi.advanceTimersByTime(20_000);
    });
    expect(summaryReload).not.toHaveBeenCalled();
    expect(fullReload).not.toHaveBeenCalled();
  });

  // 【補足】full の読み込み中は、状態バッジを summary の集約結果（Warning）で代用し、
  // 診断タブには「読み込み中」を出すことを検証する。
  it('falls back to the summary rollup badge while diagnostics are still loading', () => {
    fullState = { report: undefined, loading: true, error: undefined };
    mount();
    let text = container!.textContent ?? '';
    // Top cards come from the summary and render right away...
    // （訳）上部のカードは summary から来るので、すぐに描画される…
    expect(text).toContain('4242');
    // Before the full report lands the badge reflects the summary rollup, and
    // the full-only preflight issue is not shown yet.
    // （訳）full レポートが届く前は、バッジは summary の集約結果を反映し、
    // full にしか無い preflight の課題はまだ表示されない。
    expect(topBadgeText()).toBe('Warning');
    expect(text).not.toContain('preflight failed: node version too old');
    // ...while the detail sections (under the Diagnostics tab) show a loading
    // placeholder rather than the report.
    // （訳）…一方、（診断タブ配下の）詳細セクションはレポートではなく読み込み中の表示を出す。
    openDiagnostics();
    text = container!.textContent ?? '';
    expect(text).toContain('Loading diagnostics');
    expect(text).not.toContain('Workspace Diagnostics');
  });

  // 【補足】レポートが 1 つも無く summary の取得が失敗したとき、読み込み失敗とその理由を表示することを検証する。
  it('shows the load error when no report is available', () => {
    summaryState = {
      report: undefined,
      loading: false,
      error: new Error('connection refused'),
    };
    fullState = { report: undefined, loading: false, error: undefined };
    mount();
    const text = container!.textContent ?? '';
    expect(text).toContain('Failed to load daemon status');
    expect(text).toContain('connection refused');
  });

  // 【補足】full の取得だけが失敗した場合、ツールバーには失敗バナーを出さず、
  // 失敗表示は診断タブ内に閉じ込めることを検証する（エラーの影響範囲の局所化）。
  it('keeps the toolbar healthy when only the full fetch fails, and flags the detail section', () => {
    // Summary succeeds (cards + timestamp fresh); only the detail fetch fails.
    // （訳）summary は成功し（カードもタイムスタンプも最新）、詳細の取得だけが失敗する。
    fullState = {
      report: undefined,
      loading: false,
      error: new Error('full boom'),
    };
    mount();
    let text = container!.textContent ?? '';
    // Live summary cards still render...
    // （訳）ライブな summary のカードは描画されたまま…
    expect(text).toContain('4242');
    expect(text).toContain('http-bridge');
    // ...the toolbar does NOT show the summary-failure banner...
    // （訳）…ツールバーに summary 失敗のバナーは出ない…
    expect(text).not.toContain('Failed to load daemon status');
    // With no full report, the badge falls back to the summary rollup.
    // （訳）full レポートが無いので、バッジは summary の集約結果にフォールバックする。
    expect(topBadgeText()).toBe('Warning');
    // ...and the failure is confined to the diagnostics section (its tab).
    // （訳）…そして失敗表示は診断セクション（そのタブ）内に限定される。
    openDiagnostics();
    text = container!.textContent ?? '';
    expect(text).toContain('Failed to load diagnostics');
  });

  // 【補足】SSE（Server-Sent Events: サーバーからのイベントストリーム）の受け入れ上限
  // （maxSseConnections）を、全リスナー合計のストリーム占有数（streamOccupancy.total）と
  // 対にして「6 / 204」と表示することを検証する。REST だけの数や primary リスナーの数を
  // 誤って使っていれば値が変わるよう、意図的に異なる値を用意している。
  it('shows the SSE admission cap paired with the aggregate stream occupancy', () => {
    const withOccupancy = {
      ...summaryReport,
      limits: { ...summaryReport.limits, maxSseConnections: 204 },
      runtime: {
        ...summaryReport.runtime,
        transport: {
          ...summaryReport.runtime.transport,
          restSseActive: 3,
          streamOccupancy: {
            total: 6,
            bySurface: {
              restEvents: 3,
              agentEvents: 0,
              generation: 0,
              artifactLibrary: 0,
              hostedEvents: 0,
              acpSse: 2,
              acpWs: 1,
            },
            // A non-primary distribution the daemon really produces (streams
            // parked on the pairing listeners): total 6 ≠ primary 3, so the
            // paired assertion below reds if the row reads byListener.primary
            // instead of total (review R1-2).
            // （訳）デーモンが実際に生成する、primary 以外にも分散した分布（ペアリング用リスナーに
            // 留まっているストリーム）: total 6 ≠ primary 3 なので、行が total ではなく
            // byListener.primary を読んでいると、下の対の検証が赤くなる（レビュー R1-2）。
            byListener: { primary: 3, 'local-control': 2, 'remote-access': 1 },
          },
        },
      },
    };
    summaryState = { report: withOccupancy, loading: false, error: undefined };
    fullState = { report: undefined, loading: true, error: undefined };
    mount();
    const text = container!.textContent ?? '';
    expect(text).toContain('SSE admission (used / cap)');
    // The aggregate occupancy pairs with the cap — not the REST-only 3 and
    // not the primary listener's share (3).
    // （訳）上限と対になるのは集計した占有数である — REST だけの 3 でも、primary リスナーの分（3）でもない。
    expect(text).toContain('6 / 204');
  });

  // 【補足】占有数の内訳を持たない古いデーモンでは、上限値だけ（"204"）を表示し、
  // 代わりに restSseActive を組み合わせた誤解を招く表示（"1 / 204"）をしないことを検証する。
  it('shows the cap alone when the daemon predates the occupancy breakdown', () => {
    const capOnly = {
      ...summaryReport,
      limits: { ...summaryReport.limits, maxSseConnections: 204 },
    };
    summaryState = { report: capOnly, loading: false, error: undefined };
    fullState = { report: undefined, loading: true, error: undefined };
    mount();
    const text = container!.textContent ?? '';
    // Row renders the label and value as adjacent spans with no separator.
    // The cap-only branch must show the bare cap: pairing restSseActive (1
    // in this fixture) into the fallback would render '1 / 204' — the exact
    // misreading the row comment warns about — and both asserts below red
    // (review R1-1).
    //
    // 日本語
    // Row はラベルと値を区切り文字なしの隣接した span として描画する。上限のみの分岐では
    // 上限値だけを表示しなければならない: フォールバックで restSseActive（このフィクスチャでは 1）を
    // 組み合わせると '1 / 204' と描画される — まさに行のコメントが警告している誤読である —
    // その場合は下の 2 つの検証が両方とも赤くなる（レビュー R1-1）。
    expect(text).toContain('SSE admission (used / cap)204');
    expect(text).not.toContain('/ 204');
  });

  // 【補足】上限が null（無制限）のときは「0 / unlimited」と表示することを検証する。
  it('shows unlimited when the SSE admission cap is disabled', () => {
    const unlimited = {
      ...summaryReport,
      limits: { ...summaryReport.limits, maxSseConnections: null },
      runtime: {
        ...summaryReport.runtime,
        transport: {
          ...summaryReport.runtime.transport,
          streamOccupancy: {
            total: 0,
            bySurface: {
              restEvents: 0,
              agentEvents: 0,
              generation: 0,
              artifactLibrary: 0,
              hostedEvents: 0,
              acpSse: 0,
              acpWs: 0,
            },
            byListener: { primary: 0, 'local-control': 0, 'remote-access': 0 },
          },
        },
      },
    };
    summaryState = { report: unlimited, loading: false, error: undefined };
    fullState = { report: undefined, loading: true, error: undefined };
    mount();
    expect(container!.textContent ?? '').toContain('0 / unlimited');
  });

  // 【補足】上限の項目自体を持たない古いデーモンでは、SSE 受け入れの行を出さないことを検証する。
  it('omits the SSE admission row for daemons that predate the cap', () => {
    summaryState = { report: summaryReport, loading: false, error: undefined };
    fullState = { report: undefined, loading: true, error: undefined };
    mount();
    expect(container!.textContent ?? '').not.toContain('SSE admission');
  });

  // 【補足】ACP（Agent Client Protocol: エディタ等のクライアントとエージェントを繋ぐプロトコル）の
  // トランスポートが無効なときは「無効」と表示し、ストリーム内訳の行を出さないことを検証する。
  it('renders the ACP-disabled branch when the transport is off', () => {
    const acpOff = {
      ...summaryReport,
      runtime: {
        ...summaryReport.runtime,
        transport: {
          ...summaryReport.runtime.transport,
          acp: {
            ...summaryReport.runtime.transport.acp,
            enabled: false,
          },
        },
      },
    };
    summaryState = { report: acpOff, loading: false, error: undefined };
    fullState = { report: undefined, loading: true, error: undefined };
    mount();
    const text = container!.textContent ?? '';
    expect(text).toContain('ACP transport disabled');
    expect(text).not.toContain('ACP streams (session/SSE/WS)');
  });

  // 【補足】稼働時間・メモリ量・所要時間のフォーマッターが、単位の境界（日・GB・MB・小数秒・ミリ秒）で
  // 正しい表記になることを検証する。
  it('formats uptime, memory, and durations across unit boundaries', () => {
    const boundaries = {
      ...summaryReport,
      daemon: { ...summaryReport.daemon, uptimeMs: 90_061_000 }, // 1d 1h 1m （1 日 1 時間 1 分）
      limits: {
        ...summaryReport.limits,
        promptDeadlineMs: 1_500, // fractional seconds -> "1.5s" （小数の秒になる）
        sessionIdleTimeoutMs: 500, // sub-second -> "500ms" （1 秒未満はミリ秒表記）
      },
      runtime: {
        ...summaryReport.runtime,
        process: {
          rss: 2 * 1024 * 1024 * 1024, // 2 GB （2 ギガバイト）
          heapTotal: 1024 * 1024 * 1024,
          heapUsed: 512 * 1024 * 1024, // 512.0 MB （512 メガバイト）
        },
      },
    };
    summaryState = { report: boundaries, loading: false, error: undefined };
    fullState = { report: undefined, loading: true, error: undefined };
    mount();
    const text = container!.textContent ?? '';
    expect(text).toContain('1d 1h 1m'); // formatUptime day branch （formatUptime の日単位の分岐）
    expect(text).toContain('2.00 GB'); // formatBytes GB branch （formatBytes の GB の分岐）
    expect(text).toContain('512.0 MB'); // formatBytes MB branch （formatBytes の MB の分岐）
    expect(text).toContain('1.5s'); // formatDurationMs fractional-second branch （小数秒の分岐）
    expect(text).toContain('500ms'); // formatDurationMs sub-second branch （1 秒未満の分岐）
  });

  // 【補足】ランタイム起動中（runtime.loading）の表示と、チャネルワーカー（外部チャット連携などの
  // 子プロセス）の異常状態（停止・終了コード・エラー・再起動回数）の診断表示を検証する。
  it('surfaces runtime startup state and channel-worker diagnostics', () => {
    const degraded = {
      ...summaryReport,
      runtime: {
        ...summaryReport.runtime,
        loading: true,
        channel: { live: false },
        channelWorker: {
          enabled: true,
          state: 'exited',
          channels: ['alpha'],
          error: 'worker crashed on boot',
          restartCount: 3,
          exitCode: 1,
        },
      },
    };
    summaryState = { report: degraded, loading: false, error: undefined };
    fullState = { report: undefined, loading: true, error: undefined };
    mount();
    const text = container!.textContent ?? '';
    expect(text).toContain('Runtime is starting'); // runtime.loading cue （runtime.loading の表示）
    expect(text).toContain('down'); // channel.live === false （チャネルが停止中）
    expect(text).toContain('exited (exit 1)'); // channelWorkerState() （終了コード付きの状態文字列）
    expect(text).toContain('worker crashed on boot'); // channelWorker.error （ワーカーのエラー）
    expect(text).toContain('Worker restarts'); // restartCount > 0 （再起動回数が 1 以上のときだけ出る）
    expect(text).toContain('3');
  });

  // 【補足】ランタイムの起動失敗（runtime.error。例: ポート使用中 EADDRINUSE）を表示することを検証する。
  it('shows the runtime start-failure message', () => {
    const failed = {
      ...summaryReport,
      runtime: { ...summaryReport.runtime, error: 'bind EADDRINUSE :4170' },
    };
    summaryState = { report: failed, loading: false, error: undefined };
    fullState = { report: undefined, loading: true, error: undefined };
    mount();
    const text = container!.textContent ?? '';
    expect(text).toContain('Runtime failed to start');
    expect(text).toContain('bind EADDRINUSE :4170');
  });

  // 【補足】空・無効のときのプレースホルダー表示（ACP 無効、レート制限無効、機能フラグなし、
  // アクティブセッションなし）を検証する。
  it('renders empty/disabled placeholders (sessions, rate limit, capabilities, ACP)', () => {
    const sparseSummary = {
      ...summaryReport,
      capabilities: { protocolVersions: { serve: 1 }, features: [] },
      runtime: {
        ...summaryReport.runtime,
        rateLimit: { enabled: false, rejectedSinceStart: {} },
        transport: {
          ...summaryReport.runtime.transport,
          acp: { ...summaryReport.runtime.transport.acp, enabled: false },
        },
      },
    };
    summaryState = { report: sparseSummary, loading: false, error: undefined };
    fullState = {
      report: { ...fullReport, full: { ...fullReport.full, sessions: [] } },
      loading: false,
      error: undefined,
    };
    mount();
    let text = container!.textContent ?? '';
    // Overview placeholders: acp disabled, rate-limit disabled, empty caps.
    // （訳）Overview のプレースホルダー: ACP 無効、レート制限無効、機能フラグが空。
    expect(text).toContain('ACP transport disabled'); // acp.enabled === false （ACP が無効）
    // rate-limit disabled and empty capabilities both render "disabled"/"none".
    // （訳）レート制限無効と空の機能フラグは、それぞれ "disabled" / "none" と描画される。
    expect(text).toContain('disabled');
    expect(text).toContain('none');
    // The empty-sessions placeholder lives under the Diagnostics tab.
    // （訳）セッションが無いときのプレースホルダーは診断タブにある。
    openDiagnostics();
    text = container!.textContent ?? '';
    expect(text).toContain('No active sessions');
  });

  // 【補足】データはあるがポーリングが失敗した場合、古いカードを表示したまま
  // ツールバーに失敗バナーを出し、接続状態を Error にすることを検証する。
  it('shows the connection error when a poll fails but data is present', () => {
    // Distinct from the no-data early return: the summary has stale data plus
    // an error, so the cards render and the toolbar banner appears.
    // （訳）データが無いときの早期 return とは別のケース: summary は古いデータとエラーの両方を
    // 持っているので、カードが描画され、ツールバーのバナーも表示される。
    summaryState = {
      report: summaryReport,
      loading: false,
      error: new Error('poll failed'),
    };
    mount();
    const text = container!.textContent ?? '';
    expect(text).toContain('4242'); // stale cards still render （古いカードはまだ描画される）
    expect(text).toContain('Failed to load daemon status'); // toolbar banner （ツールバーのバナー）
    expect(text).toContain('Connection stateError');
  });

  // 【補足】レポートがまだ 1 つも届いていない純粋な読み込み中は、エラーではなく
  // 「Loading daemon status」を表示することを検証する。
  it('shows the pure loading state before any report arrives', () => {
    summaryState = { report: undefined, loading: true, error: undefined };
    fullState = { report: undefined, loading: true, error: undefined };
    mount();
    const text = container!.textContent ?? '';
    expect(text).toContain('Loading daemon status');
    expect(text).not.toContain('Failed to load daemon status');
  });

  // 【補足】ワークスペース診断のセクションが 1 つも無いときの空状態表示を検証する。
  it('renders the workspace empty-state when no sections are reported', () => {
    fullState = {
      report: { ...fullReport, full: { ...fullReport.full, workspace: {} } },
      loading: false,
      error: undefined,
    };
    mount();
    openDiagnostics();
    expect(container!.textContent ?? '').toContain(
      'No workspace diagnostics reported',
    );
  });

  // 【補足】不正な形のレスポンスで描画中に例外が起きても、外側の ErrorBoundary（React のエラー境界）が
  // 捕捉して失敗表示と実際のエラー内容を出し、画面全体が落ちないことを検証する。
  // React がエラー境界で捕捉した例外を console.error に出すため、spyOn で出力を抑制している。
  it('contains a malformed daemon response and surfaces the render error', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    // channelWorker is required by the wire type, but an older daemon could
    // omit it; the inner render would throw on `.enabled` without the boundary.
    // （訳）channelWorker は通信上の型では必須だが、古いデーモンは省略しうる。エラー境界が無いと、
    // 内側の描画が `.enabled` へのアクセスで例外を投げる。
    summaryState = {
      report: {
        ...summaryReport,
        runtime: { ...summaryReport.runtime, channelWorker: undefined },
      },
      loading: false,
      error: undefined,
    };
    fullState = { report: undefined, loading: false, error: undefined };
    mount();
    const text = container!.textContent ?? '';
    // The outer boundary fallback renders instead of the throw escaping, and
    // the function-form fallback surfaces the actual render error.
    // （訳）例外が外へ漏れる代わりに外側のエラー境界のフォールバックが描画され、
    // 関数形式のフォールバックが実際の描画エラーを表示する。
    expect(text).toContain('Failed to load daemon status');
    expect(text).toContain('enabled'); // the TypeError message is included （TypeError のメッセージが含まれる）
    errorSpy.mockRestore();
  });

  // 【補足】詳細セクション（FullDetail）内の例外は、内側のエラー境界で診断タブ内に閉じ込められ、
  // summary のカードと全体表示は生き残ることを検証する。
  it('contains a detail-section crash without losing the summary cards', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    // A malformed detail=full payload (auth omitted) throws inside FullDetail.
    // （訳）不正な形の detail=full ペイロード（auth が省略されている）は FullDetail 内で例外を投げる。
    summaryState = { report: summaryReport, loading: false, error: undefined };
    fullState = {
      report: {
        ...fullReport,
        full: {
          sessions: [],
          workspace: {},
          acpConnections: [],
          auth: undefined,
        },
      },
      loading: false,
      error: undefined,
    };
    mount();
    let text = container!.textContent ?? '';
    // Summary cards stay live...
    // （訳）summary のカードは生きたまま…
    expect(text).toContain('4242');
    // The whole-dialog (outer) fallback did NOT trigger.
    // （訳）ダイアログ全体（外側）のフォールバックは発動していない。
    expect(text).not.toContain('Failed to load daemon status');
    // ...only the detail region (its tab) shows its own boundary fallback.
    // （訳）…詳細領域（そのタブ）だけが自分のエラー境界のフォールバックを表示する。
    openDiagnostics();
    text = container!.textContent ?? '';
    expect(text).toContain('Failed to load diagnostics');
    errorSpy.mockRestore();
  });

  // 【補足】full の取得は成功したのに full セクションが含まれていない場合、永遠に「読み込み中」に
  // せず失敗として表示することを検証する。
  it('shows a failed state when the full fetch resolves without a full section', () => {
    summaryState = { report: summaryReport, loading: false, error: undefined };
    // Fetch resolved (no error, not loading) but the daemon omitted `full`.
    // （訳）取得は完了した（エラーなし・読み込み中でもない）が、デーモンが `full` を省略した。
    fullState = {
      report: { ...summaryReport },
      loading: false,
      error: undefined,
    };
    mount();
    openDiagnostics();
    const text = container!.textContent ?? '';
    expect(text).toContain('Failed to load diagnostics');
    expect(text).not.toContain('Loading diagnostics');
  });

  // 【補足】runtime.activity（実行中プロンプト数・最終アクティビティからのアイドル時間）が
  // あれば表示することを検証する。
  it('renders runtime.activity counters when the daemon reports them', () => {
    summaryState = {
      report: {
        ...summaryReport,
        runtime: {
          ...summaryReport.runtime,
          activity: {
            activePrompts: 2,
            lastActivityAt: '2026-07-03T07:59:00.000Z',
            idleSinceMs: 65_000,
          },
        },
      },
      loading: false,
      error: undefined,
    };
    fullState = { report: undefined, loading: true, error: undefined };
    mount();
    const text = container!.textContent ?? '';
    expect(text).toContain('Active prompts');
    expect(text).toContain('2');
    expect(text).toContain('Idle for');
    expect(text).toContain('1m 5s'); // formatDurationMs(65000) （65 秒は "1m 5s" と表示される）
  });

  // 【補足】idleSinceMs が null（起動後まだ一度もアクティビティが無い）なら「no activity yet」と表示する。
  it('shows "no activity yet" when idleSinceMs is null', () => {
    summaryState = {
      report: {
        ...summaryReport,
        runtime: {
          ...summaryReport.runtime,
          activity: {
            activePrompts: 0,
            lastActivityAt: null,
            idleSinceMs: null,
          },
        },
      },
      loading: false,
      error: undefined,
    };
    fullState = { report: undefined, loading: true, error: undefined };
    mount();
    expect(container!.textContent ?? '').toContain('no activity yet');
  });

  // 【補足】runtime.activity を持たない古いデーモンでは、アクティビティの行を出さないことを検証する。
  it('omits the activity rows for a daemon that predates runtime.activity', () => {
    // The default fixture has no runtime.activity — the section must not render.
    // （訳）既定のフィクスチャには runtime.activity が無い — そのセクションは描画されてはならない。
    mount();
    expect(container!.textContent ?? '').not.toContain('Active prompts');
  });

  // 【補足】表示名（displayName）の無いセッションは、診断タブでセッション ID を代わりに表示することを検証する。
  it('falls back to the session id when a session has no display name', () => {
    fullState = {
      report: {
        ...fullReport,
        full: {
          ...fullReport.full,
          sessions: [
            {
              sessionId: 'sess-no-name-9',
              workspaceCwd: '/work/demo',
              createdAt: '2026-07-03T07:00:00.000Z',
              clientCount: 1,
              subscriberCount: 0,
              attachCount: 0,
              pendingPromptCount: 0,
              pendingPermissionCount: 0,
              hasActivePrompt: false,
              lastEventId: 1,
              eventRingCount: 0,
              eventRingBytes: 0,
              eventRingEvictedEvents: 0,
              eventRingEvictedBytes: 0,
              availableCommandsSnapshotBytes: 0,
            },
          ],
        },
      },
      loading: false,
      error: undefined,
    };
    mount();
    openDiagnostics();
    expect(container!.textContent ?? '').toContain('sess-no-name-9');
  });

  // 【補足】セクションの状態を warning にした個別チェック（cell）の名前とメッセージを表示し、
  // ok / not_started の cell は問題として表示しないことを検証する。
  it('names the individual warning/error cells behind a section status', () => {
    fullState = {
      report: {
        ...fullReport,
        full: {
          ...fullReport.full,
          workspace: {
            preflight: {
              status: 'warning',
              durationMs: 8,
              summary: { initialized: true, cellsCount: 3 },
              data: {
                cells: [
                  { kind: 'node_version', status: 'ok' },
                  {
                    kind: 'auth',
                    status: 'warning',
                    error: 'No auth method configured.',
                  },
                  { kind: 'egress', status: 'not_started', hint: 'not impl' },
                ],
              },
            },
          },
        },
      },
      loading: false,
      error: undefined,
    };
    mount();
    openDiagnostics();
    const text = container!.textContent ?? '';
    // The warning cell is named with its message...
    // （訳）warning の cell は、名前とメッセージ付きで示される…
    expect(text).toContain('auth');
    expect(text).toContain('No auth method configured.');
    // ...while ok / not_started cells are not surfaced as problems.
    // （訳）…一方、ok / not_started の cell は問題として表に出ない。
    expect(text).not.toContain('node_version');
    expect(text).not.toContain('not impl');
  });

  // 【補足】チャネルワーカーが終了コードではなくシグナルで終了した場合、「exited (SIGTERM)」と
  // シグナル名を表示する分岐を検証する。
  it('formats the channel-worker signal branch', () => {
    summaryState = {
      report: {
        ...summaryReport,
        runtime: {
          ...summaryReport.runtime,
          channel: { live: false },
          channelWorker: {
            enabled: true,
            state: 'exited',
            channels: [],
            signal: 'SIGTERM', // no exitCode -> signal branch （exitCode が無いのでシグナルの分岐に入る）
          },
        },
      },
      loading: false,
      error: undefined,
    };
    fullState = { report: undefined, loading: true, error: undefined };
    mount();
    expect(container!.textContent ?? '').toContain('exited (SIGTERM)');
  });

  // 【補足】summary が取れなくても full レポート（summary の項目を含む上位集合）があれば、
  // それでカードを描画し、ツールバーに「読み込み失敗」のバナーを出さないことを検証する。
  it('suppresses the toolbar banner when the summary is absent but the full fallback provides data', () => {
    summaryState = {
      report: undefined,
      loading: false,
      error: new Error('summary poll down'),
    };
    fullState = { report: fullReport, loading: false, error: undefined };
    mount();
    const text = container!.textContent ?? '';
    // Cards render from the full fallback...
    // （訳）カードはフォールバックの full から描画される…
    expect(text).toContain('4242');
    // ...so the toolbar must not claim the dashboard failed to load.
    // （訳）…したがってツールバーは、ダッシュボードの読み込みに失敗したと主張してはならない。
    expect(text).not.toContain('Failed to load daemon status');
  });
});
