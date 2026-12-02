// @vitest-environment jsdom

import { act, type ReactNode, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DaemonHttpError } from '@qwen-code/sdk/daemon';
import type { WebShellProps } from '../App';
import { ManagedStandaloneApp } from '../ManagedStandaloneApp';
import { inferStandaloneBasePath } from '../utils/sessionPath';
import { Dialog, DialogContent, DialogTitle } from './ui/dialog';

// 【補足】このファイルの役割: WorkspaceSessionProvider（client/components/WorkspaceSessionProvider.tsx。
// 開くワークスペース/セッションを確定させてから DaemonSessionProvider ＋ App を描画するゲート）の単体テスト。
// daemon-react-sdk の DaemonSessionProvider / useWorkspace / useConnection などをモックに置き換え、
// プロバイダーのマウント回数・受け取った props や App の props を記録して、次のような観点を検証する:
// - 対象セッション/ワークスペースが変わっても App を再マウントせず props 更新で切り替えること
// - capabilities 取得待ち・失敗時の待機表示/エラー表示と再試行、テーマ・言語の扱い
// - standalone（ワークスペースに属さない）セッションの取得・作成待ち・アーカイブ解除などのゲート処理
// - ワークスペースのロック・自動登録、URL ナビゲーションとの連携
// 読み込み順序まわりの結合テストは WorkspaceSessionProvider.loading.test.tsx 側にある。

// 【補足】モックとテストで共有する状態（vi.mock の巻き上げに合わせて vi.hoisted で作る）。
// - connection / workspace: useConnection() / useWorkspace() が返す値（各テストで差し替える）
// - addWorkspace / getStandaloneSession / unarchiveStandaloneSessions: デーモン操作のスパイ
// - providerMounts / providerUnmounts / providerProps: DaemonSessionProvider のマウント回数と受け取った props
// - appProps: App が受け取った props の履歴、appDialogOpen: App 内にダイアログを開いた状態を作るフラグ
const mocks = vi.hoisted(() => ({
  connection: {
    status: 'connected',
    sessionId: 'session-a',
    workspaceCwd: '/work/a',
  } as Record<string, unknown>,
  workspace: {
    status: 'connected',
    capabilities: {
      workspaceCwd: '/work/a',
      features: ['client_identity'],
      workspaces: [
        { id: 'a', cwd: '/work/a', primary: true, trusted: true },
        { id: 'b', cwd: '/work/b', primary: false, trusted: true },
      ],
    },
    refreshCapabilities: vi.fn(async () => undefined),
  } as Record<string, unknown>,
  addWorkspace: vi.fn(),
  getStandaloneSession: vi.fn(),
  unarchiveStandaloneSessions: vi.fn(),
  providerMounts: 0,
  providerUnmounts: 0,
  providerProps: [] as Array<Record<string, unknown>>,
  appProps: [] as Array<Record<string, unknown>>,
  appDialogOpen: false,
}));

// 【補足】管理エージェント用シェルはこのテストの対象外なので何も描画しない。
vi.mock('../ManagedAgentWebShell', () => ({
  ManagedAgentWebShell: () => null,
}));
// 【補足】DaemonSessionProvider は子をそのまま描画するだけにし、props とマウント/アンマウント回数を記録する。
// useEffect の空依存配列 [] は「マウント時に 1 回実行し、アンマウント時にクリーンアップ関数を実行する」という意味。
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  DaemonSessionProvider: ({
    children,
    ...props
  }: Record<string, unknown> & { children: ReactNode }) => {
    mocks.providerProps.push(props);
    useEffect(() => {
      mocks.providerMounts += 1;
      return () => {
        mocks.providerUnmounts += 1;
      };
    }, []);
    return children;
  },
  useWorkspace: () => mocks.workspace,
  useConnection: () => mocks.connection,
  useWorkspaceActions: () => ({ addWorkspace: mocks.addWorkspace }),
}));

// 【補足】App のモック。props を記録し、初期選択ワークスペースの cwd を <output> に表示する。
// appDialogOpen なら Radix の Dialog を開いた状態で描画し、ポータルや body のポインターロックの後始末を検証できるようにする。
// <output> 要素が同一インスタンスのままかどうかで「App が再マウントされていないか」を判定する。
vi.mock('../App', () => ({
  App: (props: Record<string, unknown>) => {
    mocks.appProps.push(props);
    return (
      <>
        <output>{String(props['initialSelectedWorkspaceCwd'] ?? '')}</output>
        {mocks.appDialogOpen && (
          <Dialog open>
            <DialogContent aria-describedby={undefined}>
              <DialogTitle>Old chat dialog</DialogTitle>
              <button>Dialog action</button>
            </DialogContent>
          </Dialog>
        )}
      </>
    );
  },
}));

// 【補足】vi.mock はファイル先頭へ巻き上げられるので、ここでの通常 import でもモックが適用される。
import { WorkspaceSessionProvider } from './WorkspaceSessionProvider';

describe('WorkspaceSessionProvider targets', () => {
  let container: HTMLDivElement;
  let root: Root;

  // 【補足】各テスト前に URL を '/' に戻し、接続・ワークスペース（主 a と副 b の 2 件、どちらも信頼済み）と
  // すべてのスパイ・カウンターを初期状態へリセットする。
  beforeEach(() => {
    window.history.replaceState(null, '', '/');
    mocks.connection = {
      status: 'connected',
      sessionId: 'session-a',
      workspaceCwd: '/work/a',
    };
    mocks.workspace = {
      status: 'connected',
      capabilities: {
        workspaceCwd: '/work/a',
        features: ['client_identity'],
        workspaces: [
          { id: 'a', cwd: '/work/a', primary: true, trusted: true },
          { id: 'b', cwd: '/work/b', primary: false, trusted: true },
        ],
      },
      refreshCapabilities: vi.fn(async () => undefined),
    };
    mocks.addWorkspace.mockReset();
    mocks.getStandaloneSession.mockReset();
    mocks.unarchiveStandaloneSessions.mockReset();
    mocks.workspace.client = {
      getStandaloneSession: mocks.getStandaloneSession,
      unarchiveStandaloneSessions: mocks.unarchiveStandaloneSessions,
    };
    mocks.providerMounts = 0;
    mocks.providerUnmounts = 0;
    mocks.providerProps = [];
    mocks.appProps = [];
    mocks.appDialogOpen = false;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    window.history.replaceState(null, '', '/');
    vi.unstubAllGlobals();
  });

  // 【補足】指定したセッション ID とワークスペース cwd を対象として描画するヘルパー。
  // onSessionIdChange を引き継いで再描画すると「同じ親が対象だけを変えた」状況を再現できる。
  async function renderTarget(
    sessionId: string,
    workspaceCwd: string,
    onSessionIdChange = vi.fn(),
  ) {
    await act(async () => {
      root.render(
        <WorkspaceSessionProvider
          sessionId={sessionId}
          workspaceCwd={workspaceCwd}
          webShellProps={{ onSessionIdChange }}
        />,
      );
    });
    return onSessionIdChange;
  }

  // 【補足】別のセッション/ワークスペースへ切り替えても DaemonSessionProvider を作り直さず（マウント 1 回、
  // アンマウント 0 回）、props だけを即座に更新し、App の初期選択ワークスペースも追従することを検証。
  // 作り直すと App の状態（入力中の文字など）が失われ、画面がちらつくため。
  it('updates the provider immediately without remounting for a different target', async () => {
    const onSessionIdChange = await renderTarget('session-a', '/work/a');
    expect(mocks.providerMounts).toBe(1);
    expect(container.textContent).toBe('/work/a');

    await renderTarget('session-b', '/work/b', onSessionIdChange);
    expect(mocks.providerMounts).toBe(1);
    expect(mocks.providerUnmounts).toBe(0);
    expect(mocks.providerProps.at(-1)).toMatchObject({
      sessionId: 'session-b',
      workspaceCwd: '/work/b',
    });
    expect(container.textContent).toBe('/work/b');
    expect(mocks.appProps.at(-1)).toMatchObject({
      initialSelectedWorkspaceCwd: '/work/b',
    });
  });

  // 【補足】viewHidden（ビューを隠す。例: ログイン画面など別 UI を前面に出す）にしたとき、App が開いていた
  // ダイアログのポータルと body の pointer-events ロックを取り除き、ほかの入力欄にフォーカスできるようにすることを検証。
  // 一方でセッション接続（プロバイダー）は維持し、再表示しても再マウントしない。
  it('removes portals and modal locks while the hidden view keeps its session attached', async () => {
    mocks.appDialogOpen = true;
    await renderTarget('session-a', '/work/a');
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    expect(document.body.style.pointerEvents).toBe('none');
    await act(async () => {
      root.render(
        <WorkspaceSessionProvider
          sessionId="session-a"
          workspaceCwd="/work/a"
          viewHidden
          webShellProps={{}}
        />,
      );
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(document.body.style.pointerEvents).not.toBe('none');
    const loginInput = document.createElement('input');
    container.appendChild(loginInput);
    loginInput.focus();
    expect(document.activeElement).toBe(loginInput);
    expect(mocks.providerMounts).toBe(1);
    expect(mocks.providerUnmounts).toBe(0);
    expect(mocks.providerProps.at(-1)?.sessionId).toBe('session-a');
    mocks.appDialogOpen = false;
    await renderTarget('session-a', '/work/a');
    expect(container.textContent).toBe('/work/a');
    expect(mocks.providerMounts).toBe(1);
    expect(mocks.providerUnmounts).toBe(0);
  });

  // 【補足】ワークスペース指定の無い初期セッションは、capabilities（主ワークスペースの情報）が届くまで
  // プロバイダーをマウントせず待機表示（role="status"）を出し、届いたらマウントすることを検証。
  // どのワークスペースのセッションか確定する前に接続すると、誤ったワークスペースに紐付くおそれがあるため。
  it('waits for the primary workspace before mounting an initial session', async () => {
    const capabilities = mocks.workspace.capabilities;
    mocks.workspace = {
      ...mocks.workspace,
      status: 'connecting',
      capabilities: undefined,
    };
    const renderSession = () =>
      act(async () => {
        root.render(
          <WorkspaceSessionProvider sessionId="session-a" webShellProps={{}} />,
        );
      });

    await renderSession();
    expect(mocks.providerMounts).toBe(0);
    expect(container.querySelector('[role="status"]')).not.toBeNull();

    mocks.workspace = {
      ...mocks.workspace,
      status: 'connected',
      capabilities,
    };
    await renderSession();
    expect(mocks.providerMounts).toBe(1);
    expect(mocks.providerUnmounts).toBe(0);
    expect(mocks.providerProps.at(-1)).toMatchObject({
      sessionId: 'session-a',
    });
  });

  // 【補足】ワークスペース情報の取得が失敗（status: 'error'）したら、エラー文と「Try again」ボタンを出し、
  // 押すと refreshCapabilities が 1 回呼ばれることを検証。
  it('shows a retry when initial session workspace discovery fails', async () => {
    mocks.workspace = {
      ...mocks.workspace,
      status: 'error',
      capabilities: undefined,
    };
    await act(async () => {
      root.render(
        <WorkspaceSessionProvider sessionId="session-a" webShellProps={{}} />,
      );
    });
    expect(mocks.providerMounts).toBe(0);
    expect(container.textContent).toContain(
      'The workspace service could not be reached.',
    );
    const retry = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'Try again',
    );
    expect(retry).toBeDefined();
    await act(async () => retry?.click());
    expect(mocks.workspace.refreshCapabilities).toHaveBeenCalledOnce();
  });

  // 【補足】エラー画面に、指定言語の案内文と元のエラー内容（'502 Daemon restarting'）の両方が表示されることを検証。
  it.each([
    {
      language: 'en',
      guidance:
        'The workspace service could not be reached. Check the daemon and try again.',
    },
    {
      language: 'zh-CN',
      guidance: '无法连接工作区服务，请检查守护进程后重试。',
    },
  ] as const)(
    'shows guidance and the discovery error in $language',
    async ({ language, guidance }) => {
      mocks.workspace = {
        ...mocks.workspace,
        status: 'error',
        capabilities: undefined,
        error: new Error('502 Daemon restarting'),
      };
      await act(async () => {
        root.render(
          <WorkspaceSessionProvider
            sessionId="session-a"
            webShellProps={{ language }}
          />,
        );
      });
      expect(mocks.providerMounts).toBe(0);
      expect(container.textContent).toContain('502 Daemon restarting');
      expect(container.textContent).toContain(guidance);
    },
  );

  // 【補足】埋め込み側がテーマも言語も指定しない場合、ブラウザ言語が zh-CN でも推測で切り替えず、
  // 既定のダークテーマと英語の案内文を使うことを検証（navigator.language を一時的に上書きし、finally で元に戻す）。
  it('keeps the dark palette and English fallback when an embedder passes no opinion', async () => {
    const originalLanguage = navigator.language;
    Object.defineProperty(navigator, 'language', {
      value: 'zh-CN',
      configurable: true,
    });
    try {
      mocks.workspace = {
        ...mocks.workspace,
        status: 'error',
        capabilities: undefined,
        error: new Error('502 Daemon restarting'),
      };
      await act(async () => {
        root.render(
          <WorkspaceSessionProvider sessionId="session-a" webShellProps={{}} />,
        );
      });

      const surface = container.querySelector('[data-web-shell-root]');
      expect(surface?.className).toContain('dark');
      expect(container.textContent).toContain(
        'The workspace service could not be reached. Check the daemon and try again.',
      );
    } finally {
      Object.defineProperty(navigator, 'language', {
        value: originalLanguage,
        configurable: true,
      });
    }
  });

  // 【補足】ページ全体で解決済みのテーマ/言語（chromeTheme='light'、chromeLanguage='zh-CN'）が渡されていれば、
  // 後から表示されるエラー画面もそれに合わせる（ダーク・英語の既定へ戻らない）ことを検証（Issue #11955 の回帰テスト）。
  it('keeps resolved document chrome on later error surfaces (#11955)', async () => {
    mocks.workspace = {
      ...mocks.workspace,
      status: 'error',
      capabilities: undefined,
      error: new Error('502 Daemon restarting'),
    };
    await act(async () => {
      root.render(
        <WorkspaceSessionProvider
          sessionId="session-a"
          chromeTheme="light"
          chromeLanguage="zh-CN"
          webShellProps={{}}
        />,
      );
    });

    const surface = container.querySelector('[data-web-shell-root]');
    expect(surface?.className).not.toContain('dark');
    expect(container.textContent).toContain(
      '无法连接工作区服务，请检查守护进程后重试。',
    );
  });

  // 【補足】ワークスペースのセッションから standalone セッションへ移る場合、App 自身が
  // onSessionIdChange で「standalone へ移った」と報告済みなら、デーモンへの確認（getStandaloneSession）を省き、
  // App を再マウントせずにプロバイダーの props（workspaceCwd 無し、sessionContext=standalone）だけを更新することを検証。
  it('keeps the app mounted when opening a standalone session from a workspace', async () => {
    const onSessionIdChange = await renderTarget('session-a', '/work/a');
    const app = container.querySelector('output');
    const appReport = mocks.appProps.at(-1)?.['onSessionIdChange'] as
      | NonNullable<WebShellProps['onSessionIdChange']>
      | undefined;

    act(() => {
      appReport?.('standalone-a', undefined, undefined, {
        kind: 'standalone',
      });
    });
    await act(async () => {
      root.render(
        <WorkspaceSessionProvider
          sessionId="standalone-a"
          sessionContext={{ kind: 'standalone' }}
          webShellProps={{ onSessionIdChange }}
        />,
      );
    });

    expect(container.querySelector('output')).toBe(app);
    expect(mocks.getStandaloneSession).not.toHaveBeenCalled();
    expect(mocks.providerMounts).toBe(1);
    expect(mocks.providerUnmounts).toBe(0);
    expect(mocks.providerProps.at(-1)).toMatchObject({
      sessionId: 'standalone-a',
      sessionContext: { kind: 'standalone' },
      workspaceCwd: undefined,
    });
  });

  // 【補足】逆方向: 最初に standalone セッションとして読み込んだ（デーモンへ確認済みの）状態から、
  // ワークスペースのセッションへ移っても App を再マウントせず props だけを更新することを検証。
  it('keeps the app mounted when leaving an initially loaded standalone session', async () => {
    const onSessionIdChange = vi.fn();
    mocks.workspace = {
      ...mocks.workspace,
      capabilities: {
        workspaceCwd: '/work/a',
        features: ['standalone_sessions_v1'],
        workspaces: [
          { id: 'a', cwd: '/work/a', primary: true, trusted: true },
          { id: 'b', cwd: '/work/b', primary: false, trusted: true },
        ],
      },
    };
    mocks.getStandaloneSession.mockResolvedValue({
      sessionId: 'standalone-a',
      sourceType: 'standalone',
      context: { kind: 'standalone' },
      isArchived: false,
    });
    await act(async () => {
      root.render(
        <WorkspaceSessionProvider
          sessionId="standalone-a"
          sessionContext={{ kind: 'standalone' }}
          webShellProps={{ onSessionIdChange }}
        />,
      );
    });
    await vi.waitFor(() => expect(mocks.providerMounts).toBe(1));
    const app = container.querySelector('output');

    await act(async () => {
      root.render(
        <WorkspaceSessionProvider
          sessionId="session-b"
          workspaceCwd="/work/b"
          webShellProps={{ onSessionIdChange }}
        />,
      );
    });

    expect(container.querySelector('output')).toBe(app);
    expect(mocks.providerMounts).toBe(1);
    expect(mocks.providerUnmounts).toBe(0);
    expect(mocks.providerProps.at(-1)).toMatchObject({
      sessionId: 'session-b',
      workspaceCwd: '/work/b',
    });
  });

  // 【補足】対象を素早く行ったり来たり切り替えても、プロバイダーは 1 つのまま（再マウント無し）で、
  // 最後に指定した対象が props に反映されることを検証。
  it('keeps one provider during rapid prop changes', async () => {
    const onSessionIdChange = await renderTarget('session-a', '/work/a');

    await renderTarget('session-b', '/work/b', onSessionIdChange);
    await renderTarget('session-a', '/work/a', onSessionIdChange);
    expect(mocks.providerProps.at(-1)).toMatchObject({
      sessionId: 'session-a',
      workspaceCwd: '/work/a',
    });
    await renderTarget('session-b', '/work/b', onSessionIdChange);
    expect(mocks.providerMounts).toBe(1);
    expect(mocks.providerUnmounts).toBe(0);
  });

  // 【補足】App 内でセッションが切り替わったとき（App が onSessionIdChange を呼ぶ）、その通知が
  // ホスト（埋め込み側）の onSessionIdChange へそのまま 1 回だけ中継されることを検証。
  // また transactionalSessionSwitching をプロバイダーに渡さない（既定動作のまま）ことも確認している。
  it('passes session changes from the app to the host', async () => {
    const onSessionIdChange = await renderTarget('session-a', '/work/a');
    expect(mocks.providerProps.at(-1)).not.toHaveProperty(
      'transactionalSessionSwitching',
    );
    const appReport = mocks.appProps.at(-1)?.['onSessionIdChange'] as (
      sessionId: string,
      workspaceId: string,
      workspaceCwd: string,
    ) => void;
    appReport('session-b', 'b', '/work/b');
    expect(onSessionIdChange).toHaveBeenCalledWith('session-b', 'b', '/work/b');
    expect(onSessionIdChange).toHaveBeenCalledOnce();
  });

  // 【補足】明示された sessionContext（cwd=/work/a）が workspaceCwd（/work/b）と食い違っていても、
  // ここでは書き換えずにそのままプロバイダーへ渡すことを検証。矛盾の検出はプロバイダー側の
  // 衝突チェックに任せるため、情報を失わないようにしている。
  it('preserves an explicit workspace context for provider conflict checks', async () => {
    await act(async () => {
      root.render(
        <WorkspaceSessionProvider
          sessionId="session-b"
          workspaceCwd="/work/b"
          sessionContext={{ kind: 'workspace', cwd: '/work/a' }}
          webShellProps={{}}
        />,
      );
    });

    expect(mocks.providerProps.at(-1)).toMatchObject({
      sessionId: 'session-b',
      sessionContext: { kind: 'workspace', cwd: '/work/a' },
      workspaceCwd: '/work/b',
    });
  });

  // 【補足】workspaceCwd が無くても sessionContext（kind: 'workspace'）の cwd からワークスペースを解決し、
  // プロバイダーの workspaceCwd と App の初期選択ワークスペースに反映することを検証。
  it('resolves an explicit workspace context through the workspace gate', async () => {
    await act(async () => {
      root.render(
        <WorkspaceSessionProvider
          sessionId="session-b"
          sessionContext={{ kind: 'workspace', cwd: '/work/b' }}
          webShellProps={{}}
        />,
      );
    });

    expect(mocks.providerProps.at(-1)).toMatchObject({
      sessionId: 'session-b',
      sessionContext: { kind: 'workspace', cwd: '/work/b' },
      workspaceCwd: '/work/b',
    });
    expect(mocks.appProps.at(-1)).toMatchObject({
      initialSelectedWorkspaceCwd: '/work/b',
    });
  });

  // 【補足】URL ナビゲーション有効時に、URL が存在しないワークスペースを指していたらエラー画面を出し、
  // 「New session」で URL を '/' に戻してセッション未指定（新規チャット）の状態から始め直せることを検証。
  it('recovers from an unavailable URL workspace to an empty chat', async () => {
    window.history.replaceState(null, '', '/session/missing?workspace=missing');
    await act(async () => {
      root.render(
        <WorkspaceSessionProvider urlNavigation={{}} webShellProps={{}} />,
      );
    });
    expect(location.pathname).toBe('/session/missing');
    const startFresh = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'New session',
    );
    expect(startFresh).toBeDefined();
    await act(async () => startFresh!.click());
    expect(location.pathname).toBe('/');
    expect(location.search).toBe('');
    expect(mocks.providerProps.at(-1)).toMatchObject({ sessionId: undefined });
  });

  // 【補足】管理（managed）モードのシェルを描画するヘルパー。fetch をスタブして ManagedStandaloneApp に
  // 「managed モード」の設定を返させ、そこから渡される managedAgentProvider を WorkspaceSessionProvider に注入する。
  // こちらは URL ナビゲーション有効（basePath は現在のパスから推定）。
  // 以降のテストは「管理ビュー（Managed）とローカルセッション（Local）のどちらが選ばれているか」で、
  // デーモン側のゲート（ワークスペース未検出の拒否・ロック・capabilities 待ち）を適用するか免除するかを検証する。
  async function renderManagedShell(extra: { lockWorkspaceCwd?: string } = {}) {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          mode: 'managed',
          productScope: 'local:installation-1',
          agentId: 'qwen-code',
          enableWorkspaceBinding: true,
        }),
      ),
    );
    await act(async () =>
      root.render(
        <ManagedStandaloneApp daemonToken="browser-token">
          {(managedAgentProvider) => (
            <WorkspaceSessionProvider
              urlNavigation={{
                basePath: inferStandaloneBasePath(window.location.pathname),
              }}
              lockWorkspaceCwd={extra.lockWorkspaceCwd}
              webShellProps={{ managedAgentProvider }}
            />
          )}
        </ManagedStandaloneApp>,
      ),
    );
  }

  // 【補足】上と同じだが URL ナビゲーションを使わず、対象を props（sessionId / workspaceCwd）で渡すホスト向けの版。
  async function renderManagedShellWithoutNavigation(
    extra: {
      sessionId?: string;
      workspaceCwd?: string;
      lockWorkspaceCwd?: string;
    } = {},
  ) {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          mode: 'managed',
          productScope: 'local:installation-1',
          agentId: 'qwen-code',
          enableWorkspaceBinding: true,
        }),
      ),
    );
    await act(async () =>
      root.render(
        <ManagedStandaloneApp daemonToken="browser-token">
          {(managedAgentProvider) => (
            <WorkspaceSessionProvider
              sessionId={extra.sessionId}
              workspaceCwd={extra.workspaceCwd}
              lockWorkspaceCwd={extra.lockWorkspaceCwd}
              webShellProps={{ managedAgentProvider }}
            />
          )}
        </ManagedStandaloneApp>,
      ),
    );
  }

  // 【補足】URL ナビゲーション無しのホストが存在しないワークスペースのローカルセッションを props で指定した場合、
  // 管理ビューがあってもデーモンのゲートで拒否（「Workspace not found」、プロバイダー未マウント）することを検証。
  it('keeps the workspace refusal for a props-driven host without urlNavigation', async () => {
    window.history.replaceState(null, '', '/');
    await renderManagedShellWithoutNavigation({
      sessionId: 'session-missing',
      workspaceCwd: '/work/missing',
    });
    // This path has no route, so the view is classified by the host target:
    // an explicit local session target must keep the daemon gate.
    // この経路にはルート（URL）が無いので、ビューの種類はホストが指定した対象で判定される。
    // ローカルセッションが明示的に指定されている以上、デーモンのゲートを維持しなければならない。
    expect(mocks.providerMounts).toBe(0);
    expect(container.textContent).toContain('Workspace not found');
  });

  // 【補足】props 駆動のホストでローカルの対象が無い場合は管理ホームが既定になり、ロック対象ワークスペースの
  // 自動登録（addWorkspace）が失敗してもゲートを免除してプロバイダーをマウントすることを検証。
  it('keeps the managed home exempt for a props-driven host without a local target', async () => {
    window.history.replaceState(null, '', '/');
    mocks.addWorkspace.mockRejectedValueOnce(
      new Error('daemon unreachable') as never,
    );
    await renderManagedShellWithoutNavigation({
      lockWorkspaceCwd: '/work/locked',
    });
    await act(async () => {
      await Promise.resolve();
    });
    // No local target: the host still defaults to the managed home, so the
    // exemption has to survive the props-path classification.
    // ローカルの対象が無いので、ホストは引き続き管理ホームを既定とする。したがって props 経路での
    // ビュー判定でもゲート免除が維持されなければならない。
    expect(mocks.providerMounts).toBe(1);
  });

  // 【補足】管理ビュー（?managed=1）で standalone のコンテキストを持つ場合、デーモンのワークスペース取得が
  // エラーでも、エラー画面ではなくプロバイダーをマウントすることを検証。
  it('exempts the workspace-error gate for a managed view carrying a standalone context', async () => {
    window.history.replaceState(null, '', '/?managed=1');
    mocks.workspace = {
      ...mocks.workspace,
      status: 'error',
      capabilities: undefined,
    };
    await act(async () => {
      root.render(
        <WorkspaceSessionProvider
          sessionId="standalone-a"
          sessionContext={{ kind: 'standalone' }}
          webShellProps={{ managedAgentProvider: { canCancel: true } }}
        />,
      );
    });

    // The managed home bypasses the daemon gate: the provider mounts instead
    // of the workspace-unavailable surface.
    // 管理ホームはデーモンのゲートを通らない。「ワークスペースを利用できない」画面の代わりにプロバイダーがマウントされる。
    expect(mocks.providerMounts).toBe(1);
    expect(mocks.providerProps.at(-1)).toMatchObject({
      sessionId: 'standalone-a',
      sessionContext: { kind: 'standalone' },
    });
  });

  // 【補足】管理ビューでは standalone セッションの解決手順（デーモンへの問い合わせ → 待機/作成/アーカイブ解除…の段階）を
  // 丸ごと飛ばし、getStandaloneSession を呼ばずにすぐ描画することを検証。
  it('skips the standalone resolution ladder for a managed view', async () => {
    window.history.replaceState(null, '', '/?managed=1');
    // Capabilities present but without the standalone feature: the resolver
    // effect early-returns, so the managed view must render before the
    // resolution gates instead of stranding on "Resolving session…".
    //
    // 日本語
    // capabilities はあるが standalone 機能を含まない状態: 解決処理の effect は早期 return するので、
    // 管理ビューは解決用のゲートより前に描画されなければならない（「Resolving session…」で止まってはならない）。
    await act(async () => {
      root.render(
        <WorkspaceSessionProvider
          sessionId="standalone-a"
          sessionContext={{ kind: 'standalone' }}
          webShellProps={{ managedAgentProvider: { canCancel: true } }}
        />,
      );
    });

    expect(mocks.providerMounts).toBe(1);
    expect(mocks.getStandaloneSession).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain('Resolving session');
  });

  // 【補足】デーモンが standalone 機能（standalone_sessions_v1）を持っていても、管理ビューでは問い合わせを始めないことを検証。
  it('skips the resolution ladder for a managed view even when the daemon advertises standalone sessions', async () => {
    window.history.replaceState(null, '', '/?managed=1');
    // The capability alone must not start lookups the managed early return
    // would discard: the resolver effect carries the same managed guard.
    // 機能が広告されているというだけで、管理ビューの早期 return が結局捨ててしまう問い合わせを始めてはならない。
    // 解決処理の effect にも同じ管理ビュー用のガードが入っている。
    (mocks.workspace.capabilities as { features: string[] }).features.push(
      'standalone_sessions_v1',
    );
    await act(async () => {
      root.render(
        <WorkspaceSessionProvider
          sessionId="standalone-a"
          sessionContext={{ kind: 'standalone' }}
          webShellProps={{ managedAgentProvider: { canCancel: true } }}
        />,
      );
    });
    expect(mocks.providerMounts).toBe(1);
    expect(mocks.getStandaloneSession).not.toHaveBeenCalled();
  });

  // 【補足】管理ビューの履歴（managed=1 と managedSession）を復元する URL に、古いローカルセッションの指定
  // （/session/... や workspace / context パラメーター）が残っていても、それを対象にせず管理ビューを表示し、
  // URL からも古いローカル指定を取り除く（管理用パラメーターは残す）ことを検証。basePath 付き（/app/）も確認する。
  it.each([
    '/session/old-runtime?workspace=missing',
    '/app/session/old-runtime?workspace=missing',
    '/session/old-runtime?context=standalone',
    '/session/old-runtime?context=live',
  ])(
    'restores Managed history without a stale Local target from %s',
    async (path) => {
      window.history.replaceState(
        null,
        '',
        `${path}&managed=1&managedSession=gateway-session`,
      );
      await renderManagedShell();
      expect(mocks.providerMounts).toBe(1);
      expect(mocks.providerProps.at(-1)).toMatchObject({
        sessionId: undefined,
        sessionContext: undefined,
        workspaceCwd: undefined,
      });
      expect(mocks.appProps.at(-1)?.['managedAgentProvider']).toMatchObject({
        canCancel: true,
      });
      expect(mocks.getStandaloneSession).not.toHaveBeenCalled();
      expect(window.location.pathname).toBe(
        path.startsWith('/app/') ? '/app' : '/',
      );
      const params = new URLSearchParams(window.location.search);
      expect(params.get('managed')).toBe('1');
      expect(params.get('managedSession')).toBe('gateway-session');
      expect(params.has('workspace')).toBe(false);
      expect(params.has('context')).toBe(false);
    },
  );

  // 【補足】history.state に古いローカルセッションの遷移元情報が残っていても、管理ビューの設定ページ
  // （/settings?managed=1）を復元する際にそれを対象にしないことを検証。
  it('restores a Managed settings page without a stale Local history target', async () => {
    window.history.replaceState(
      {
        __qwenWebShellNavigation: {
          basePath: '',
          source: `${window.location.origin}/session/old-runtime?workspace=missing`,
        },
      },
      '',
      '/settings?managed=1&managedSession=gateway-session',
    );
    await renderManagedShell();
    expect(mocks.providerMounts).toBe(1);
    expect(mocks.providerProps.at(-1)?.['sessionId']).toBeUndefined();
    expect(window.location.pathname).toBe('/settings');
    expect(
      new URLSearchParams(window.location.search).get('managedSession'),
    ).toBe('gateway-session');
  });

  // 【補足】managed=0 でローカルセッションを明示した URL なら、管理機能が利用可能でもそのローカルセッションを開き、
  // URL もそのまま保つことを検証（App には managedAgentProvider も渡される）。
  it('keeps an explicit Local session target when Managed is also available', async () => {
    window.history.replaceState(
      null,
      '',
      '/session/session-b?workspace=b&managed=0&managedSession=gateway-session',
    );
    await renderManagedShell();
    expect(mocks.providerProps.at(-1)).toMatchObject({
      sessionId: 'session-b',
      workspaceCwd: '/work/b',
    });
    expect(mocks.appProps.at(-1)).toMatchObject({
      initialSelectedWorkspaceCwd: '/work/b',
      managedAgentProvider: expect.objectContaining({ canCancel: true }),
    });
    expect(window.location.pathname).toBe('/session/session-b');
    expect(new URLSearchParams(window.location.search).get('workspace')).toBe(
      'b',
    );
    expect(new URLSearchParams(window.location.search).get('managed')).toBe(
      '0',
    );
  });

  // 【補足】managed=0 のローカルセッションでワークスペースが存在しなければ、管理ビューへ逃がさず拒否画面を出すことを検証。
  it('keeps the unavailable workspace refusal for an explicit Local session', async () => {
    window.history.replaceState(
      null,
      '',
      '/session/session-missing?workspace=missing&managed=0',
    );
    await renderManagedShell();
    expect(mocks.providerMounts).toBe(0);
    expect(container.textContent).toContain('Workspace not found');
    expect(window.location.pathname).toBe('/session/session-missing');
    expect(new URLSearchParams(window.location.search).get('managed')).toBe(
      '0',
    );
  });

  // 【補足】managed=0 が無くても、URL がローカルセッションを明示していればローカル扱いとし、拒否画面を出すことを検証。
  it('keeps the workspace refusal for a local session without managed=0', async () => {
    window.history.replaceState(
      null,
      '',
      '/session/session-missing?workspace=missing',
    );
    await renderManagedShell();
    // The managed view is not what this URL selects: no `managed=1`, and the
    // chat route carries an explicit local session target. The daemon gate
    // must still refuse instead of mounting the shell.
    // この URL が選んでいるのは管理ビューではない（`managed=1` が無く、チャットのルートがローカルセッションを
    // 明示している）。よってデーモンのゲートはシェルをマウントせず、引き続き拒否しなければならない。
    expect(mocks.providerMounts).toBe(0);
    expect(container.textContent).toContain('Workspace not found');
  });

  // 【補足】ホストが lockWorkspaceCwd（このワークスペースに固定する制約）を指定し、その自動登録が失敗した場合、
  // ローカルセッションではプロバイダーをマウントしない（制約を守る）ことを検証。
  it('keeps the lockWorkspaceCwd constraint for a local session without managed=0', async () => {
    window.history.replaceState(null, '', '/session/session-a?workspace=a');
    mocks.addWorkspace.mockRejectedValueOnce(
      new Error('daemon unreachable') as never,
    );
    await renderManagedShell({ lockWorkspaceCwd: '/work/locked' });
    await act(async () => {
      await Promise.resolve();
    });
    // The host constraint must still hold for the local session even though a
    // managed provider is injected: no daemon session provider may mount while
    // the locked workspace is unresolved or refused.
    // 管理プロバイダーが注入されていても、ローカルセッションにはホストの制約が引き続き適用される。
    // ロック対象のワークスペースが未解決または拒否されている間は、デーモンのセッションプロバイダーをマウントしてはならない。
    expect(mocks.providerMounts).toBe(0);
  });

  // 【補足】管理ビュー（?managed=1）が選ばれている間は、ロック対象の登録が失敗してもゲートを免除することを検証。
  it('keeps the managed view exempt while it is the selected view', async () => {
    window.history.replaceState(null, '', '/?managed=1');
    mocks.addWorkspace.mockRejectedValueOnce(
      new Error('daemon unreachable') as never,
    );
    await renderManagedShell({ lockWorkspaceCwd: '/work/locked' });
    await act(async () => {
      await Promise.resolve();
    });
    // The managed view is explicitly selected, so the daemon workspace lock
    // must not take the page over.
    // 管理ビューが明示的に選ばれているので、デーモンのワークスペースロックがページを乗っ取ってはならない。
    expect(mocks.providerMounts).toBe(1);
  });

  // 【補足】managed パラメーターが無いルートページ（'/'）も既定で管理ホームとなるため、同様に免除されることを検証。
  it('keeps the default managed home exempt without a managed param', async () => {
    window.history.replaceState(null, '', '/');
    mocks.addWorkspace.mockRejectedValueOnce(
      new Error('daemon unreachable') as never,
    );
    await renderManagedShell({ lockWorkspaceCwd: '/work/locked' });
    await act(async () => {
      await Promise.resolve();
    });
    // No `managed` param, but a root page defaults to the managed home, so the
    // exemption must hold; a `managed=1`-only rule would regress this.
    // `managed` パラメーターは無いが、ルートページは既定で管理ホームになるので免除は維持されなければならない。
    // 「`managed=1` のときだけ免除」という規則にするとこのケースが退行する。
    expect(mocks.providerMounts).toBe(1);
  });

  // 【補足】デーモンのワークスペース取得がエラーでも、管理ビューではページ全体のエラー画面を出さないことを検証。
  it('keeps the managed view exempt when the daemon workspace errors', async () => {
    window.history.replaceState(null, '', '/?managed=1');
    mocks.workspace = {
      status: 'error',
      capabilities: undefined,
      error: new Error('daemon down'),
      refreshCapabilities: vi.fn(async () => undefined),
    };
    await renderManagedShell({ lockWorkspaceCwd: '/work/locked' });
    await act(async () => {
      await Promise.resolve();
    });
    // The managed view owns its error surfaces; the daemon's full-page
    // workspace error must not take it over.
    // 管理ビューは自前のエラー表示を持つ。デーモンのページ全体のワークスペースエラーが乗っ取ってはならない。
    expect(mocks.providerMounts).toBe(1);
    expect(container.textContent).not.toContain(
      'The workspace service could not be reached.',
    );
  });

  // 【補足】デーモンの capabilities 読み込み中でも、管理ビューは待機表示を出さずに即座にマウントすることを検証。
  it('keeps the managed view exempt while daemon capabilities load', async () => {
    window.history.replaceState(null, '', '/?managed=1');
    mocks.workspace = {
      status: 'connecting',
      capabilities: undefined,
      refreshCapabilities: vi.fn(async () => undefined),
    };
    await renderManagedShell({ lockWorkspaceCwd: '/work/locked' });
    await act(async () => {
      await Promise.resolve();
    });
    // The capabilities spinner belongs to local sessions; the managed view
    // mounts immediately instead of waiting on the daemon.
    // capabilities 読み込み中のスピナーはローカルセッション用。管理ビューはデーモンを待たずに即座にマウントする。
    expect(mocks.providerMounts).toBe(1);
    expect(container.querySelector('[role="status"]')).toBeNull();
  });

  // 【補足】URL ルートを持たないホストが解決可能なローカル対象を props で指定した場合、管理ホームではなく
  // ローカルセッションとして描画することを検証。
  it('renders the local view for a route-less host with a resolvable local target', async () => {
    window.history.replaceState(null, '', '/');
    await renderManagedShellWithoutNavigation({
      sessionId: 'session-a',
      workspaceCwd: '/work/a',
    });
    await act(async () => {
      await Promise.resolve();
    });
    // The daemon session provider mounts (gates kept, workspace resolves), and
    // the app receives the local target — it must not classify the view as the
    // managed home and cover the local session.
    // デーモンのセッションプロバイダーがマウントされ（ゲートは維持され、ワークスペースも解決される）、App には
    // ローカルの対象が渡る。ビューを管理ホームと判定してローカルセッションを覆い隠してはならない。
    expect(mocks.providerMounts).toBe(1);
    expect(mocks.providerProps.at(-1)).toMatchObject({
      sessionId: 'session-a',
      workspaceCwd: '/work/a',
    });
    expect(container.textContent).toBe('/work/a');
  });

  // 【補足】存在しないワークスペースを指す sessionContext でエラーになった後、「New session」を押したら
  // その不正なコンテキストを捨て、対象未指定（主ワークスペースでの新規セッション）にすることを検証。
  it('drops an unavailable explicit context for a primary new session', async () => {
    await act(async () => {
      root.render(
        <WorkspaceSessionProvider
          sessionId="session-missing"
          sessionContext={{ kind: 'workspace', cwd: '/work/missing' }}
          webShellProps={{}}
        />,
      );
    });

    const startFresh = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'New session',
    );
    await act(async () => startFresh?.click());

    expect(mocks.providerProps.at(-1)).toMatchObject({
      sessionId: undefined,
      sessionContext: undefined,
      workspaceCwd: undefined,
    });
  });

  // 【補足】新しい対象のワークスペースが未解決（capabilities 無し）の間は、前のセッションの App を
  // 表示し続けない（アンマウントする）ことを検証。古い画面を見せたままだと、ユーザーが誤って前のセッションに入力してしまう。
  it('does not keep the previous app visible while a target is unresolved', async () => {
    const onSessionIdChange = await renderTarget('session-a', '/work/a');
    mocks.workspace = {
      ...mocks.workspace,
      capabilities: undefined,
    };

    await renderTarget('session-b', '/work/missing', onSessionIdChange);
    expect(mocks.providerUnmounts).toBe(1);
    expect(container.textContent).not.toContain('/work/a');
  });

  // 【補足】新しい対象のワークスペースが見つからずエラーになった場合、前の App に戻さずエラー
  // （「Failed to load workspace」）を表示し、ホストの onSessionIdChange も呼ばない（勝手に対象を書き換えない）ことを検証。
  it('shows the target workspace error without restoring the previous app', async () => {
    const onSessionIdChange = await renderTarget('session-a', '/work/a');
    onSessionIdChange.mockClear();
    mocks.workspace = {
      ...mocks.workspace,
      status: 'error',
      capabilities: {
        workspaceCwd: '/work/a',
        features: ['client_identity'],
        workspaces: [{ id: 'a', cwd: '/work/a', primary: true, trusted: true }],
      },
    };

    await renderTarget('session-b', '/work/missing', onSessionIdChange);

    expect(container.textContent).not.toContain('/work/a');
    expect(container.textContent).toContain('Failed to load workspace');
    expect(onSessionIdChange).not.toHaveBeenCalled();

    await renderTarget('session-b', '/work/missing', onSessionIdChange);
    expect(onSessionIdChange).not.toHaveBeenCalled();
  });

  // 【補足】一度も接続に成功していない（connection.status: 'error'）対象は、次の対象が未解決の間に
  // 保持し続けず、アンマウントすることを検証。
  it('does not preserve a target that never connected', async () => {
    mocks.connection = { status: 'error' };
    const onSessionIdChange = await renderTarget('session-a', '/work/a');
    mocks.workspace = {
      ...mocks.workspace,
      capabilities: {
        workspaceCwd: '/work/a',
        features: ['client_identity'],
        workspaces: [{ id: 'a', cwd: '/work/a', primary: true, trusted: true }],
      },
    };

    await renderTarget('session-b', '/work/missing', onSessionIdChange);

    expect(mocks.providerUnmounts).toBe(1);
    expect(container.textContent).not.toContain('/work/a');
  });

  // 【補足】機能フラグ（features）が空の古いデーモンでも、対象切り替えでプロバイダーを作り直さないことを検証。
  it('keeps one provider for legacy daemons', async () => {
    mocks.workspace = {
      ...mocks.workspace,
      capabilities: {
        workspaceCwd: '/work/a',
        features: [],
        workspaces: [
          { id: 'a', cwd: '/work/a', primary: true, trusted: true },
          { id: 'b', cwd: '/work/b', primary: false, trusted: true },
        ],
      },
    };
    const onSessionIdChange = await renderTarget('session-a', '/work/a');
    await renderTarget('session-b', '/work/b', onSessionIdChange);
    expect(mocks.providerMounts).toBe(1);
    expect(mocks.providerUnmounts).toBe(0);
    expect(mocks.appProps.at(-1)).toMatchObject({
      initialSelectedWorkspaceCwd: '/work/b',
    });
  });

  // 【補足】セッションもワークスペースも指定しない新規チャットでは、capabilities 取得前から空の入力欄（App）を
  // マウントしておき、取得後も作り直さないことを検証。ユーザーがすぐ入力を始められるようにするため。
  it('keeps an empty composer mounted while discovering the workspace', async () => {
    mocks.workspace = { ...mocks.workspace, capabilities: undefined };
    await act(async () => {
      root.render(<WorkspaceSessionProvider webShellProps={{}} />);
    });
    expect(mocks.providerMounts).toBe(1);

    mocks.workspace = {
      ...mocks.workspace,
      capabilities: {
        workspaceCwd: '/work/a',
        features: ['client_identity'],
        workspaces: [{ id: 'a', cwd: '/work/a', primary: true, trusted: true }],
      },
    };
    await act(async () => {
      root.render(<WorkspaceSessionProvider webShellProps={{}} />);
    });

    expect(mocks.providerMounts).toBe(1);
    expect(mocks.providerUnmounts).toBe(0);
  });

  // 【補足】standalone セッションへのディープリンク（URL 直指定）は、プロバイダーをマウントする前に
  // getStandaloneSession でその ID が実在するか厳密に確認し、確認後は workspaceCwd 無しでマウントすることを検証。
  // デーモン内部の保存先パス（/internal/conversations/...）をワークスペースとして扱わない点も確認している。
  it('exact-checks a standalone deep link before mounting its provider', async () => {
    mocks.workspace = {
      ...mocks.workspace,
      capabilities: {
        workspaceCwd: '/work/a',
        features: ['standalone_sessions_v1'],
        workspaces: [{ id: 'a', cwd: '/work/a', primary: true, trusted: true }],
      },
      client: {
        getStandaloneSession: mocks.getStandaloneSession,
        unarchiveStandaloneSessions: mocks.unarchiveStandaloneSessions,
      },
    };
    mocks.getStandaloneSession.mockResolvedValue({
      sessionId: 'standalone-a',
      workspaceCwd: '/internal/conversations/standalone-a',
      sourceType: 'standalone',
      context: { kind: 'standalone' },
      isArchived: false,
    });

    await act(async () => {
      root.render(
        <WorkspaceSessionProvider
          sessionId="standalone-a"
          sessionContext={{ kind: 'standalone' }}
          webShellProps={{}}
        />,
      );
    });
    await act(async () => {
      await vi.waitFor(() =>
        expect(mocks.getStandaloneSession).toHaveBeenCalledWith('standalone-a'),
      );
    });
    await act(async () => Promise.resolve());

    expect(mocks.providerMounts).toBe(1);
    expect(mocks.providerProps.at(-1)).toMatchObject({
      sessionId: 'standalone-a',
      sessionContext: { kind: 'standalone' },
    });
    expect(mocks.providerProps.at(-1)?.['workspaceCwd']).toBeUndefined();
  });

  // 【補足】デーモンが standalone 機能を持たない場合は、存在しない API を呼ばずに
  // 「Standalone conversations are unavailable」を表示し、プロバイダーもマウントしないことを検証。
  it('never calls a standalone route when the capability is absent', async () => {
    mocks.workspace = {
      ...mocks.workspace,
      capabilities: {
        workspaceCwd: '/work/a',
        features: [],
        workspaces: [{ id: 'a', cwd: '/work/a', primary: true, trusted: true }],
      },
      client: {
        getStandaloneSession: mocks.getStandaloneSession,
        unarchiveStandaloneSessions: mocks.unarchiveStandaloneSessions,
      },
    };

    await act(async () => {
      root.render(
        <WorkspaceSessionProvider
          sessionId="standalone-a"
          sessionContext={{ kind: 'standalone' }}
          webShellProps={{}}
        />,
      );
    });

    expect(mocks.getStandaloneSession).not.toHaveBeenCalled();
    expect(mocks.providerMounts).toBe(0);
    expect(container.textContent).toContain(
      'Standalone conversations are unavailable',
    );
  });

  // 【補足】ディープリンク先の standalone セッションが 404（standalone_session_not_found）なら
  // 「Conversation not found」を表示し、「New session」でセッション ID 無しの standalone 下書きへ切り替えるよう
  // ホストへ通知（onSessionIdChange(undefined, undefined, undefined, { kind: 'standalone' })）することを検証。
  it('offers a standalone draft when an exact deep link is missing', async () => {
    const onSessionIdChange = vi.fn();
    mocks.workspace = {
      ...mocks.workspace,
      capabilities: {
        workspaceCwd: '/work/a',
        features: ['standalone_sessions_v1'],
        workspaces: [{ id: 'a', cwd: '/work/a', primary: true, trusted: true }],
      },
      client: {
        getStandaloneSession: mocks.getStandaloneSession,
        unarchiveStandaloneSessions: mocks.unarchiveStandaloneSessions,
      },
    };
    mocks.getStandaloneSession.mockRejectedValue(
      new DaemonHttpError(
        404,
        { code: 'standalone_session_not_found' },
        'not found',
      ),
    );

    await act(async () => {
      root.render(
        <WorkspaceSessionProvider
          sessionId="standalone-missing"
          sessionContext={{ kind: 'standalone' }}
          webShellProps={{ onSessionIdChange }}
        />,
      );
    });
    await act(async () => {
      await vi.waitFor(() =>
        expect(container.textContent).toContain('Conversation not found'),
      );
    });

    const startFresh = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'New session',
    );
    await act(async () => startFresh?.click());

    expect(onSessionIdChange).toHaveBeenCalledWith(
      undefined,
      undefined,
      undefined,
      { kind: 'standalone' },
    );
    expect(mocks.providerMounts).toBe(0);
  });

  // 【補足】アーカイブ済みのセッションへのディープリンクは、自動で開かずに「This conversation is archived」を表示し、
  // ユーザーが「Unarchive」を押してアーカイブ解除が成功した後で初めてプロバイダーをマウントすることを検証。
  it('requires an explicit successful unarchive before mounting an archived deep link', async () => {
    mocks.workspace = {
      ...mocks.workspace,
      capabilities: {
        workspaceCwd: '/work/a',
        features: ['standalone_sessions_v1'],
        workspaces: [{ id: 'a', cwd: '/work/a', primary: true, trusted: true }],
      },
      client: {
        getStandaloneSession: mocks.getStandaloneSession,
        unarchiveStandaloneSessions: mocks.unarchiveStandaloneSessions,
      },
    };
    mocks.getStandaloneSession.mockResolvedValue({
      sessionId: 'standalone-a',
      workspaceCwd: '/internal/conversations/standalone-a',
      sourceType: 'standalone',
      context: { kind: 'standalone' },
      isArchived: true,
    });
    mocks.unarchiveStandaloneSessions.mockResolvedValue({
      unarchived: ['standalone-a'],
      alreadyActive: [],
      resolvedConflicts: [],
      notFound: [],
      errors: [],
    });

    await act(async () => {
      root.render(
        <WorkspaceSessionProvider
          sessionId="standalone-a"
          sessionContext={{ kind: 'standalone' }}
          webShellProps={{}}
        />,
      );
    });
    await act(async () => {
      await vi.waitFor(() =>
        expect(container.textContent).toContain(
          'This conversation is archived',
        ),
      );
    });
    expect(mocks.providerMounts).toBe(0);

    const unarchive = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'Unarchive',
    );
    await act(async () => unarchive?.click());

    expect(mocks.unarchiveStandaloneSessions).toHaveBeenCalledWith([
      'standalone-a',
    ]);
    expect(mocks.providerMounts).toBe(1);
  });

  // 【補足】URL の ID が大文字小文字混在（Standalone-A）で、デーモンが正規化した小文字 ID（standalone-a）で
  // 解除結果を返しても、同じセッションとして成功扱いにしてマウントすることを検証（要求には URL の ID をそのまま渡す）。
  it('accepts normalized daemon ids when unarchiving a mixed-case deep link', async () => {
    mocks.workspace = {
      ...mocks.workspace,
      capabilities: {
        workspaceCwd: '/work/a',
        features: ['standalone_sessions_v1'],
        workspaces: [{ id: 'a', cwd: '/work/a', primary: true, trusted: true }],
      },
      client: {
        getStandaloneSession: mocks.getStandaloneSession,
        unarchiveStandaloneSessions: mocks.unarchiveStandaloneSessions,
      },
    };
    mocks.getStandaloneSession.mockResolvedValue({
      sessionId: 'standalone-a',
      sourceType: 'standalone',
      context: { kind: 'standalone' },
      isArchived: true,
    });
    mocks.unarchiveStandaloneSessions.mockResolvedValue({
      unarchived: ['standalone-a'],
      alreadyActive: [],
      resolvedConflicts: [],
      notFound: [],
      errors: [],
    });

    await act(async () => {
      root.render(
        <WorkspaceSessionProvider
          sessionId="Standalone-A"
          sessionContext={{ kind: 'standalone' }}
          webShellProps={{}}
        />,
      );
    });
    await vi.waitFor(() =>
      expect(container.textContent).toContain('This conversation is archived'),
    );
    const unarchive = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'Unarchive',
    );

    await act(async () => unarchive?.click());

    expect(mocks.unarchiveStandaloneSessions).toHaveBeenCalledWith([
      'Standalone-A',
    ]);
    expect(mocks.providerMounts).toBe(1);
  });

  // 【補足】非同期処理の競合（レースコンディション）の検証。手順:
  // 1. セッション a（アーカイブ済み）で「Unarchive」を押す（解除結果はまだ返さず保留）
  // 2. その間に別セッション b へ移動（b の問い合わせも保留）→「Opening conversation」表示
  // 3. 遅れて a の解除成功が届いても無視し、b の画面のまま（プロバイダー未マウント）であること
  // 4. b の問い合わせ結果（アーカイブ済み）が届くと、b のアーカイブ表示になること
  // 古い要求の結果で別セッションを開いてしまう不具合を防ぐ。
  it('ignores a stale unarchive result after navigating to another standalone session', async () => {
    let resolveUnarchive!: (value: {
      unarchived: string[];
      alreadyActive: string[];
      resolvedConflicts: string[];
      notFound: string[];
      errors: Array<{ sessionId: string; message: string }>;
    }) => void;
    let resolveNextLookup!: (value: {
      sessionId: string;
      sourceType: 'standalone';
      context: { kind: 'standalone' };
      isArchived: boolean;
    }) => void;
    const unarchivePromise = new Promise<
      Parameters<typeof resolveUnarchive>[0]
    >((resolve) => {
      resolveUnarchive = resolve;
    });
    const nextLookupPromise = new Promise<
      Parameters<typeof resolveNextLookup>[0]
    >((resolve) => {
      resolveNextLookup = resolve;
    });
    mocks.workspace = {
      ...mocks.workspace,
      capabilities: {
        workspaceCwd: '/work/a',
        features: ['standalone_sessions_v1'],
        workspaces: [{ id: 'a', cwd: '/work/a', primary: true, trusted: true }],
      },
      client: {
        getStandaloneSession: mocks.getStandaloneSession,
        unarchiveStandaloneSessions: mocks.unarchiveStandaloneSessions,
      },
    };
    mocks.getStandaloneSession.mockImplementation((requestedSessionId) =>
      requestedSessionId === 'standalone-a'
        ? Promise.resolve({
            sessionId: 'standalone-a',
            sourceType: 'standalone',
            context: { kind: 'standalone' },
            isArchived: true,
          })
        : nextLookupPromise,
    );
    mocks.unarchiveStandaloneSessions.mockReturnValue(unarchivePromise);

    await act(async () => {
      root.render(
        <WorkspaceSessionProvider
          sessionId="standalone-a"
          sessionContext={{ kind: 'standalone' }}
          webShellProps={{}}
        />,
      );
    });
    await vi.waitFor(() =>
      expect(container.textContent).toContain('This conversation is archived'),
    );
    const unarchive = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'Unarchive',
    );
    act(() => unarchive?.click());

    await act(async () => {
      root.render(
        <WorkspaceSessionProvider
          sessionId="standalone-b"
          sessionContext={{ kind: 'standalone' }}
          webShellProps={{}}
        />,
      );
    });
    await vi.waitFor(() =>
      expect(mocks.getStandaloneSession).toHaveBeenCalledWith('standalone-b'),
    );
    await act(async () => {
      resolveUnarchive({
        unarchived: ['standalone-a'],
        alreadyActive: [],
        resolvedConflicts: [],
        notFound: [],
        errors: [],
      });
      await unarchivePromise;
    });

    expect(container.textContent).toContain('Opening conversation');
    expect(mocks.providerMounts).toBe(0);

    await act(async () => {
      resolveNextLookup({
        sessionId: 'standalone-b',
        sourceType: 'standalone',
        context: { kind: 'standalone' },
        isArchived: true,
      });
      await nextLookupPromise;
    });
    await vi.waitFor(() =>
      expect(container.textContent).toContain('This conversation is archived'),
    );
    expect(mocks.providerMounts).toBe(0);
  });

  // 【補足】アーカイブ解除の最中にセッションが削除され、結果が notFound に入って返った場合は
  // 「Conversation not found」を表示し、マウントしないことを検証。
  it('shows not found when an archived deep link disappears during unarchive', async () => {
    mocks.workspace = {
      ...mocks.workspace,
      capabilities: {
        workspaceCwd: '/work/a',
        features: ['standalone_sessions_v1'],
        workspaces: [{ id: 'a', cwd: '/work/a', primary: true, trusted: true }],
      },
      client: {
        getStandaloneSession: mocks.getStandaloneSession,
        unarchiveStandaloneSessions: mocks.unarchiveStandaloneSessions,
      },
    };
    mocks.getStandaloneSession.mockResolvedValue({
      sessionId: 'standalone-a',
      sourceType: 'standalone',
      context: { kind: 'standalone' },
      isArchived: true,
    });
    mocks.unarchiveStandaloneSessions.mockResolvedValue({
      unarchived: [],
      alreadyActive: [],
      notFound: ['standalone-a'],
      errors: [],
    });

    await act(async () => {
      root.render(
        <WorkspaceSessionProvider
          sessionId="standalone-a"
          sessionContext={{ kind: 'standalone' }}
          webShellProps={{}}
        />,
      );
    });
    await vi.waitFor(() =>
      expect(container.textContent).toContain('This conversation is archived'),
    );
    const unarchive = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'Unarchive',
    );

    await act(async () => unarchive?.click());

    expect(container.textContent).toContain('Conversation not found');
    expect(mocks.providerMounts).toBe(0);
  });

  // 【補足】一度解決した standalone セッションは、言語変更や capabilities オブジェクトの再取得（中身は同じでも別インスタンス）
  // があっても再問い合わせ・再マウントしない（getStandaloneSession は 1 回のみ）ことを検証。
  it('keeps a resolved standalone provider mounted across language and capability refreshes', async () => {
    mocks.workspace = {
      ...mocks.workspace,
      capabilities: {
        workspaceCwd: '/work/a',
        features: ['standalone_sessions_v1'],
      },
    };
    mocks.getStandaloneSession.mockResolvedValue({
      sessionId: 'standalone-a',
      sourceType: 'standalone',
      context: { kind: 'standalone' },
      isArchived: false,
    });
    await act(async () => {
      root.render(
        <WorkspaceSessionProvider
          sessionId="standalone-a"
          sessionContext={{ kind: 'standalone' }}
          webShellProps={{ language: 'en' }}
        />,
      );
    });
    await vi.waitFor(() => expect(mocks.providerMounts).toBe(1));

    mocks.workspace = {
      ...mocks.workspace,
      capabilities: {
        workspaceCwd: '/work/a',
        features: ['standalone_sessions_v1'],
      },
    };
    await act(async () => {
      root.render(
        <WorkspaceSessionProvider
          sessionId="standalone-a"
          sessionContext={{ kind: 'standalone' }}
          webShellProps={{ language: 'zh-CN' }}
        />,
      );
    });

    expect(mocks.getStandaloneSession).toHaveBeenCalledOnce();
    expect(mocks.providerMounts).toBe(1);
    expect(mocks.providerUnmounts).toBe(0);
  });

  // 【補足】standalone の下書きから App 自身が新しいセッションを作成し、その ID を報告した場合は、
  // デーモンへの存在確認を省いてそのまま信頼し、再マウントせずに続行することを検証。
  // 作成直後に確認を挟むと、画面が一瞬「解決中」に切り替わってしまうため。
  it('trusts a standalone session id reported by the mounted App', async () => {
    const onSessionIdChange = vi.fn();
    mocks.workspace = {
      ...mocks.workspace,
      capabilities: {
        workspaceCwd: '/work/a',
        features: ['standalone_sessions_v1'],
      },
    };
    await act(async () => {
      root.render(
        <WorkspaceSessionProvider
          sessionContext={{ kind: 'standalone' }}
          webShellProps={{ onSessionIdChange }}
        />,
      );
    });
    expect(mocks.providerMounts).toBe(1);
    const reportedChange = mocks.appProps.at(-1)?.['onSessionIdChange'] as
      | NonNullable<WebShellProps['onSessionIdChange']>
      | undefined;
    act(() => {
      reportedChange?.('standalone-created', undefined, undefined, {
        kind: 'standalone',
      });
    });
    await act(async () => {
      root.render(
        <WorkspaceSessionProvider
          sessionId="standalone-created"
          sessionContext={{ kind: 'standalone' }}
          webShellProps={{ onSessionIdChange }}
        />,
      );
    });

    expect(onSessionIdChange).toHaveBeenCalled();
    expect(mocks.getStandaloneSession).not.toHaveBeenCalled();
    expect(mocks.providerMounts).toBe(1);
    expect(mocks.providerUnmounts).toBe(0);
  });

  // 【補足】存在しないセッションで「Conversation not found」になった後、下書きへ移って新しいセッションを作成した場合、
  // 以前の問い合わせエラーを新しいセッションに持ち越して表示しないことを検証。
  it('does not show a stale lookup error for a newly created session', async () => {
    const onSessionIdChange = vi.fn();
    mocks.workspace = {
      ...mocks.workspace,
      capabilities: {
        workspaceCwd: '/work/a',
        features: ['standalone_sessions_v1'],
      },
    };
    mocks.getStandaloneSession.mockRejectedValue(
      new DaemonHttpError(
        404,
        { code: 'standalone_session_not_found' },
        'not found',
      ),
    );
    await act(async () => {
      root.render(
        <WorkspaceSessionProvider
          sessionId="missing"
          sessionContext={{ kind: 'standalone' }}
          webShellProps={{ onSessionIdChange }}
        />,
      );
    });
    await vi.waitFor(() =>
      expect(container.textContent).toContain('Conversation not found'),
    );

    await act(async () => {
      root.render(
        <WorkspaceSessionProvider
          sessionContext={{ kind: 'standalone' }}
          webShellProps={{ onSessionIdChange }}
        />,
      );
    });
    const reportedChange = mocks.appProps.at(-1)?.['onSessionIdChange'] as
      | NonNullable<WebShellProps['onSessionIdChange']>
      | undefined;
    act(() => {
      reportedChange?.('standalone-created', undefined, undefined, {
        kind: 'standalone',
      });
    });
    await act(async () => {
      root.render(
        <WorkspaceSessionProvider
          sessionId="standalone-created"
          sessionContext={{ kind: 'standalone' }}
          webShellProps={{ onSessionIdChange }}
        />,
      );
    });

    expect(container.textContent).not.toContain('Conversation not found');
    expect(mocks.providerMounts).toBeGreaterThan(0);
  });

  // 【補足】standalone のコンテキストとワークスペース指定（workspaceId）が同時に与えられた矛盾したリンクは、
  // デーモンへ問い合わせずにエラー文を表示して拒否することを検証（どちらを信じるべきか決められないため）。
  it('rejects conflicting standalone and workspace targets', async () => {
    await act(async () => {
      root.render(
        <WorkspaceSessionProvider
          sessionId="standalone-a"
          workspaceId="a"
          sessionContext={{ kind: 'standalone' }}
          webShellProps={{}}
        />,
      );
    });

    expect(mocks.getStandaloneSession).not.toHaveBeenCalled();
    expect(mocks.providerMounts).toBe(0);
    expect(container.textContent).toContain(
      'A standalone or Live conversation link cannot include a workspace target.',
    );
  });
});
