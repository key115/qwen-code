// @vitest-environment jsdom

// 【補足】このファイルの役割: useLiveVoice.ts（Live 音声通話の状態を管理する React フック）のテスト。
// フックはデーモンの liveStatus を 1 秒間隔でポーリングし、startLive/stopLive/setLiveMute で
// 通話を操作する。ブラウザ自身が音声端末になる場合は useLiveBrowserHost から WebSocket 経由の
// 状態プッシュ（onStatus）も受け取る。現在の状態は live-presence.ts の「プレゼンス」として公開され、
// サイドバー等が通話中の表示に使う。
// 検証の中心は「複数の情報源（ポーリング・プッシュ・操作の応答）が競合したとき、古い情報が
// 新しい情報を上書きしないこと」と「デーモン停止中はポーリングを止めること」。
// 依存するフック（useWorkspace・セッションカタログ・useLiveBrowserHost）はすべてモックに差し替える。
import { act, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonClient } from '@qwen-code/sdk/daemon';
import { useLiveVoice, type UseLiveVoiceResult } from './useLiveVoice';
import { getLivePresence, setLivePresence } from './live-presence';
import { offlineDaemon } from '../daemon/availability.test-fixtures.js';
import { DaemonAvailabilityContext } from '../daemon/availability-context.js';
import { I18nProvider } from '../i18n';

// 【補足】React に act() を使うテスト環境であることを伝えるフラグ。
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

// 【補足】デーモン API クライアントとワークスペースのモック。capabilities.features に
// 'realtime_voice' を入れて、ネイティブホスト対応のデーモンとして振る舞わせる。
const mocks = vi.hoisted(() => {
  const liveStatus = vi.fn();
  const client = {
    liveStatus,
    startLive: vi.fn(),
    stopLive: vi.fn(),
    setLiveMute: vi.fn(),
  };
  return {
    liveStatus,
    client,
    workspace: {
      capabilities: { features: ['realtime_voice'] },
      client,
      refreshCapabilities: vi.fn(async () => undefined),
    },
  };
});

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => mocks.workspace,
}));

// 【補足】セッション一覧（サイドバー）への通知のモック。音声通話用セッションが作られたことを伝える先。
const catalogMocks = vi.hoisted(() => ({
  sessionCreated: vi.fn(),
}));

vi.mock('../session-catalog/session-catalog-hooks', () => ({
  useSessionCatalogController: () => catalogMocks,
}));

// 【補足】useLiveBrowserHost のモック。フックに渡された onStatus を保存し、テストから
// 「ホストのソケット経由で状態がプッシュされた」状況を自由に発火できるようにする。
const browserHostMock = vi.hoisted(() => ({
  onStatus: undefined as ((status: unknown) => void) | undefined,
}));

vi.mock('./useLiveBrowserHost', () => ({
  useLiveBrowserHost: (options: { onStatus?: (status: unknown) => void }) => {
    browserHostMock.onStatus = options.onStatus;
    return {
      phase: 'idle',
      closeReason: undefined,
      errorMessage: undefined,
      captureMode: undefined,
      inputLevel: { current: { level: 0, at: 0, dropping: false } },
      connect: vi.fn(),
      disconnect: vi.fn(),
    };
  },
}));

// 【補足】モジュール全体で共有されるプレゼンスと、差し替えた client を毎回元に戻す。
afterEach(() => {
  setLivePresence(mocks.client as unknown as DaemonClient, undefined);
  document.body.replaceChildren();
  mocks.workspace.client = mocks.client;
  vi.clearAllMocks();
});

describe('useLiveVoice', () => {
  // 【補足】デーモン停止中はポーリング・focus・refresh() のどれでも読み込まず、中国語の警告を表示する。
  // 復帰時に 1 回再取得し、停止前に送った古い読み込みが後から届いても無視されることを確認する。
  it('parks offline polling, localizes the warning and ignores an old read after recovery', async () => {
    vi.useFakeTimers();
    const { server, availability } = offlineDaemon('https://daemon.example', [
      'realtime_voice',
    ]);
    let resolveOld!: (value: unknown) => void;
    const fresh = { v: 1, available: true, state: 'idle', shortcut: '' };
    mocks.liveStatus
      .mockReturnValueOnce(new Promise((resolve) => (resolveOld = resolve)))
      .mockResolvedValue(fresh);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    let live!: UseLiveVoiceResult;
    function Harness() {
      live = useLiveVoice();
      return <>{live.status?.message ?? live.status?.state}</>;
    }
    try {
      await act(async () =>
        root.render(
          <DaemonAvailabilityContext.Provider value={availability}>
            <I18nProvider language="zh-CN">
              <Harness />
            </I18nProvider>
          </DaemonAvailabilityContext.Provider>,
        ),
      );
      expect(mocks.liveStatus).toHaveBeenCalledOnce();
      await act(async () => availability.check(true));
      expect(container.textContent).toBe('无法连接服务。');
      await act(async () => {
        window.dispatchEvent(new Event('focus'));
        await live.refresh();
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(mocks.liveStatus).toHaveBeenCalledOnce();
      expect(live.loading).toBe(false);

      server.healthy = true;
      await act(async () => availability.check(true));
      expect(mocks.liveStatus).toHaveBeenCalledTimes(2);
      expect(live.status).toEqual(fresh);
      await act(async () => resolveOld({ ...fresh, state: 'listening' }));
      expect(live.status).toEqual(fresh);
      expect(mocks.client.startLive).not.toHaveBeenCalled();
      expect(mocks.client.stopLive).not.toHaveBeenCalled();
      expect(mocks.client.setLiveMute).not.toHaveBeenCalled();
    } finally {
      act(() => root.unmount());
      availability.dispose();
      vi.useRealTimers();
    }
  });

  // 【補足】デーモンに到達できない間は、通話中（listening）のプレゼンスを取り下げる（古い表示を残さない）。
  it('retires the published presence while the daemon is unavailable', async () => {
    vi.useFakeTimers();
    const { server, availability } = offlineDaemon('https://daemon.example', [
      'realtime_voice',
    ]);
    mocks.liveStatus.mockResolvedValue({
      v: 1,
      available: true,
      state: 'listening',
      shortcut: '',
      callId: 'call-1',
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    function Harness() {
      useLiveVoice();
      return null;
    }
    try {
      await act(async () =>
        root.render(
          <DaemonAvailabilityContext.Provider value={availability}>
            <Harness />
          </DaemonAvailabilityContext.Provider>,
        ),
      );
      await act(async () => {
        await Promise.resolve();
      });
      expect(
        getLivePresence(mocks.client as unknown as DaemonClient)?.state,
      ).toBe('listening');
      server.healthy = false;
      await act(async () => availability.check(true));
      expect(
        getLivePresence(mocks.client as unknown as DaemonClient),
      ).toBeUndefined();
    } finally {
      act(() => root.unmount());
      availability.dispose();
      vi.useRealTimers();
    }
  });

  // 【補足】begin() で即座に connecting のプレゼンスを出し（UI に「接続中」の行を表示）、
  // プッシュで coordinator（音声通話用のセッション情報）が届いたらセッション一覧に通知して
  // capabilities を再取得する。ページを再読み込みしなくても新セッションが見えるようにするため。
  it('publishes a pending voice row immediately and discovers its session without reload', async () => {
    mocks.liveStatus.mockResolvedValue({
      v: 1,
      available: true,
      state: 'idle',
      shortcut: '',
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    let live: UseLiveVoiceResult | undefined;
    function Harness() {
      live = useLiveVoice();
      return null;
    }
    await act(async () => {
      root.render(<Harness />);
      await Promise.resolve();
    });

    act(() => live?.begin());
    expect(
      getLivePresence(mocks.client as unknown as DaemonClient)?.state,
    ).toBe('connecting');

    await act(async () => {
      browserHostMock.onStatus?.({
        v: 1,
        available: true,
        state: 'starting',
        shortcut: '',
        callId: 'voice-call',
        coordinator: {
          workspaceCwd: '/conversations',
          workspaceId: 'conversations-workspace',
          sessionId: 'voice-session',
        },
      });
      await Promise.resolve();
    });

    expect(catalogMocks.sessionCreated).toHaveBeenCalledWith(
      '/conversations',
      'voice-session',
    );
    expect(mocks.workspace.refreshCapabilities).toHaveBeenCalledOnce();
    expect(
      getLivePresence(mocks.client as unknown as DaemonClient)?.coordinator
        ?.sessionId,
    ).toBe('voice-session');
    act(() => root.unmount());
  });
  // 【補足】React の StrictMode は開発時に effect を「実行→破棄→再実行」する。その際に
  // 非同期の結果が「アンマウント済み」と誤判定されて捨てられないこと、読み込みが 1 回で済むことを確認する。
  it('keeps asynchronous status updates mounted across StrictMode replay', async () => {
    let resolveStatus: ((value: unknown) => void) | undefined;
    mocks.liveStatus.mockReturnValue(
      new Promise((resolve) => {
        resolveStatus = resolve;
      }),
    );
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    function Harness() {
      const live = useLiveVoice();
      return <span>{live.status?.state ?? 'pending'}</span>;
    }

    act(() => {
      root.render(
        <StrictMode>
          <Harness />
        </StrictMode>,
      );
    });
    expect(container.textContent).toBe('pending');

    await act(async () => {
      resolveStatus?.({
        v: 1,
        available: true,
        state: 'idle',
        shortcut: 'Command+Q',
      });
      await Promise.resolve();
    });

    expect(container.textContent).toBe('idle');
    expect(mocks.liveStatus).toHaveBeenCalledOnce();

    act(() => root.unmount());
  });

  // 【補足】start() を同期的に 2 回呼んでも API は 1 回だけ。React の state（mutating）は描画確定まで
  // 反映されないので、state ではなく useLiveVoice.ts の mutationRef（useRef）で即時に排他しないと二重送信になる。
  it('serializes mutations before React can commit the mutating state', async () => {
    mocks.liveStatus.mockResolvedValue({
      v: 1,
      available: true,
      state: 'idle',
      shortcut: 'Command+Q',
    });
    let resolveStart: ((value: unknown) => void) | undefined;
    mocks.workspace.client.startLive.mockReturnValue(
      new Promise((resolve) => {
        resolveStart = resolve;
      }),
    );
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    let live: UseLiveVoiceResult | undefined;

    function Harness() {
      live = useLiveVoice();
      return null;
    }

    await act(async () => {
      root.render(<Harness />);
      await Promise.resolve();
    });

    let first: Promise<void> | undefined;
    let second: Promise<void> | undefined;
    act(() => {
      first = live?.start('new');
      second = live?.start('new');
    });

    expect(mocks.workspace.client.startLive).toHaveBeenCalledOnce();
    expect(mocks.workspace.client.startLive).toHaveBeenCalledWith('new');

    await act(async () => {
      resolveStart?.({
        v: 1,
        available: true,
        state: 'listening',
        shortcut: 'Command+Q',
      });
      await Promise.all([first, second]);
    });

    act(() => root.unmount());
  });

  // 【補足】先に送ったポーリングの古い応答（idle）が、後から完了した start の結果（listening）を上書きしないこと。
  it('does not let an older status poll overwrite a completed mutation', async () => {
    let resolveStatus: ((value: unknown) => void) | undefined;
    mocks.liveStatus.mockReturnValue(
      new Promise((resolve) => {
        resolveStatus = resolve;
      }),
    );
    mocks.workspace.client.startLive.mockResolvedValue({
      v: 1,
      available: true,
      state: 'listening',
      shortcut: 'Command+Q',
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    let live: UseLiveVoiceResult | undefined;

    function Harness() {
      live = useLiveVoice();
      return <span>{live.status?.state ?? 'pending'}</span>;
    }

    await act(async () => {
      root.render(<Harness />);
      await Promise.resolve();
    });
    await act(async () => {
      await live?.start('new');
    });
    expect(container.textContent).toBe('listening');

    await act(async () => {
      resolveStatus?.({
        v: 1,
        available: true,
        state: 'idle',
        shortcut: 'Command+Q',
      });
      await Promise.resolve();
    });
    expect(container.textContent).toBe('listening');

    act(() => root.unmount());
  });

  // 【補足】ワークスペース切り替え等で client が置き換わった後、古い client の応答が届いても無視すること。
  it('ignores a status response from a replaced workspace client', async () => {
    let resolveOldStatus: ((value: unknown) => void) | undefined;
    const oldClient = {
      liveStatus: vi.fn(
        () =>
          new Promise((resolve) => {
            resolveOldStatus = resolve;
          }),
      ),
      startLive: vi.fn(),
      stopLive: vi.fn(),
      setLiveMute: vi.fn(),
    };
    const newClient = {
      liveStatus: vi.fn().mockResolvedValue({
        v: 1,
        available: true,
        state: 'listening',
        shortcut: 'Command+Q',
      }),
      startLive: vi.fn(),
      stopLive: vi.fn(),
      setLiveMute: vi.fn(),
    };
    mocks.workspace.client = oldClient;
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    function Harness() {
      const live = useLiveVoice();
      return <span>{live.status?.state ?? 'pending'}</span>;
    }

    await act(async () => {
      root.render(<Harness />);
      await Promise.resolve();
    });
    mocks.workspace.client = newClient;
    await act(async () => {
      root.render(<Harness />);
      await Promise.resolve();
    });
    expect(container.textContent).toBe('listening');

    await act(async () => {
      resolveOldStatus?.({
        v: 1,
        available: true,
        state: 'idle',
        shortcut: 'Command+Q',
      });
      await Promise.resolve();
    });
    expect(container.textContent).toBe('listening');

    act(() => root.unmount());
  });

  it('does not let a slow poll overwrite a fresher pushed status', async () => {
    let resolvePoll: ((value: unknown) => void) | undefined;
    mocks.liveStatus.mockReturnValue(
      new Promise((resolve) => {
        resolvePoll = resolve;
      }),
    );
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    function Harness() {
      const live = useLiveVoice();
      return (
        <span>
          {live.status?.state ?? 'pending'}|{String(live.loading)}
        </span>
      );
    }
    act(() => root.render(<Harness />));

    // The daemon pushes "speaking" over the Host socket while the poll that
    // was sent earlier is still in flight...
    // 先に送ったポーリングがまだ応答待ちの間に、デーモンがホストのソケット経由で "speaking" をプッシュする...
    act(() => {
      browserHostMock.onStatus?.({
        v: 1,
        available: true,
        state: 'speaking',
        shortcut: '',
      });
    });
    expect(container.textContent).toBe('speaking|false');

    // ...and that older answer finally arrives.
    // ...そしてその古い応答がようやく届く。
    await act(async () => {
      resolvePoll?.({ v: 1, available: true, state: 'idle', shortcut: '' });
      await Promise.resolve();
    });
    expect(container.textContent).toBe('speaking|false');
    act(() => root.unmount());
  });

  it('keeps the mutation error when a push lands before the mutation settles', async () => {
    mocks.liveStatus.mockResolvedValue({
      v: 1,
      available: true,
      state: 'idle',
      shortcut: 'Command+Q',
    });
    let rejectStart: ((error: Error) => void) | undefined;
    mocks.workspace.client.startLive.mockReturnValue(
      new Promise((_resolve, reject) => {
        rejectStart = reject;
      }),
    );
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    let live: UseLiveVoiceResult | undefined;

    function Harness() {
      live = useLiveVoice();
      return (
        <span>
          {live.status?.state ?? 'pending'}|
          {live.status?.message ?? 'no-message'}
        </span>
      );
    }

    await act(async () => {
      root.render(<Harness />);
      await Promise.resolve();
    });
    expect(container.textContent).toBe('idle|no-message');

    let startPromise: Promise<void> | undefined;
    act(() => {
      startPromise = live?.start('new');
    });

    // The daemon pushes the new Host state over the socket before the
    // mutation's HTTP response finishes; the push must not discard the
    // mutation's own outcome.
    // 操作（mutation）の HTTP 応答が終わる前に、デーモンが新しいホスト状態をソケットでプッシュする。
    // そのプッシュが操作自身の結果（ここではエラー）を捨ててしまってはならない。
    act(() => {
      browserHostMock.onStatus?.({
        v: 1,
        available: true,
        state: 'listening',
        shortcut: '',
      });
    });
    expect(container.textContent).toBe('listening|no-message');

    await act(async () => {
      rejectStart?.(new Error('provider validation failed'));
      await startPromise;
    });

    expect(container.textContent).toBe('error|provider validation failed');
    act(() => root.unmount());
  });

  it('does not start a status poll while a mutation is in flight', async () => {
    vi.useFakeTimers();
    try {
      mocks.liveStatus.mockResolvedValue({
        v: 1,
        available: true,
        state: 'idle',
        shortcut: 'Command+Q',
      });
      let resolveStart: ((value: unknown) => void) | undefined;
      mocks.workspace.client.startLive.mockReturnValue(
        new Promise((resolve) => {
          resolveStart = resolve;
        }),
      );
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      let live: UseLiveVoiceResult | undefined;

      function Harness() {
        live = useLiveVoice();
        return <span>{live.status?.state ?? 'pending'}</span>;
      }

      await act(async () => {
        root.render(<Harness />);
        await Promise.resolve();
      });
      expect(container.textContent).toBe('idle');

      let startPromise: Promise<void> | undefined;
      act(() => {
        startPromise = live?.start('new');
      });

      // The 1 s poll interval fires while the mutation is still pending;
      // polling now would race the mutation's own delivered status.
      // 操作がまだ保留中のうちに 1 秒のポーリング間隔が来る。ここでポーリングすると、
      // 操作が返す状態と競合してしまう。
      await act(async () => {
        vi.advanceTimersByTime(1_100);
      });

      // The mutation settles only after that: its outcome must stand.
      // 操作はその後に完了する。その結果がそのまま最終状態として残らなければならない。
      await act(async () => {
        resolveStart?.({
          v: 1,
          available: true,
          state: 'listening',
          shortcut: 'Command+Q',
        });
        await startPromise;
      });

      expect(container.textContent).toBe('listening');
      expect(mocks.liveStatus).toHaveBeenCalledTimes(1);
      act(() => root.unmount());
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not stack duplicate polls while pushes keep arriving', async () => {
    vi.useFakeTimers();
    try {
      // A slow daemon: the poll never settles within the test.
      // 遅いデーモン: このテスト中にポーリングは決して完了しない。
      mocks.liveStatus.mockReturnValue(new Promise(() => {}));
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);

      function Harness() {
        const live = useLiveVoice();
        return <span>{live.status?.state ?? 'pending'}</span>;
      }
      act(() => root.render(<Harness />));

      // Each push bumps the poll generation to retire stale answers; the
      // interval must not turn that into a new request while one is in
      // flight (a Host call pushes several times per second).
      // プッシュのたびにポーリングの世代番号を進めて古い応答を無効化する。しかしポーリング間隔の
      // タイマーが、それを理由に（まだ応答待ちのリクエストがあるのに）新しいリクエストを出してはならない
      // （通話中のホストは毎秒何度もプッシュする）。
      for (let i = 0; i < 2; i++) {
        act(() => {
          browserHostMock.onStatus?.({
            v: 1,
            available: true,
            state: 'speaking',
            shortcut: '',
          });
        });
        await act(async () => {
          vi.advanceTimersByTime(1_100);
        });
      }

      expect(mocks.liveStatus).toHaveBeenCalledTimes(1);
      act(() => root.unmount());
    } finally {
      vi.useRealTimers();
    }
  });
});
