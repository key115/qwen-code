// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, useContext } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { webcrypto } from 'node:crypto';
import {
  TurnNotificationContext,
  type TurnNotificationObserver,
} from './daemon/session/turn-notification-context';
import { useBrowserNotificationSettings } from './browser-turn-notifications';

// 【補足】このファイルの役割: Web Shell ライブラリの公開エントリ client/index.tsx のテスト。
// 主な対象は WebShellWithProviders（外部ホストアプリが埋め込む最上位コンポーネント）で、
// デーモン接続用 Provider（DaemonWorkspaceProvider / DaemonSessionProvider）で App を包み、
// ワークスペースの選択・固定（lock）、ブラウザ通知、エラー境界（ErrorBoundary）、各種 props の受け渡しを担う。
// テストの方針: デーモン SDK と App 本体はモックに差し替え、モックが受け取った props や
// Context の値を配列（sessionProviderProps / appProps 等）に記録し、「何がどう渡されたか」を検証する。
// 実際のデーモン通信は一切行わない。

// Drive a render throw from inside DaemonWorkspaceProvider so we can prove the
// top-level boundary sits *outside* the daemon providers (a boundary nested
// under them couldn't catch their own throw).
//
// 日本語
// DaemonWorkspaceProvider の内部から描画時の例外を投げられるようにして、最上位のエラー境界が
// デーモン Provider の「外側」にあることを証明する（Provider の内側にある境界では、
// Provider 自身が投げた例外は捕まえられないため）。
// 【補足】以下の変数・配列は、モックが受け取った値を記録する「観測用」の入れ物。afterEach で毎回リセットする。
// workspaceCapabilities はモックの useWorkspace() が返す「デーモンに登録済みのワークスペース一覧」。
let workspaceShouldThrow = false;
const sessionUnmounted = vi.fn();
const sessionProviderProps: Array<Record<string, unknown>> = [];
const appProps: Array<Record<string, unknown>> = [];
const notificationObservers: Array<TurnNotificationObserver | undefined> = [];
const notificationSettings: Array<
  ReturnType<typeof useBrowserNotificationSettings>
> = [];
let workspaceCapabilities: {
  workspaceCwd?: string;
  workspaces?: Array<{
    id: string;
    cwd: string;
    primary: boolean;
    trusted?: boolean;
  }>;
} = {
  workspaceCwd: '/workspace',
  workspaces: [{ id: 'primary', cwd: '/workspace', primary: true }],
};
const addWorkspace = vi.fn();
const refreshCapabilities = vi.fn();
// 【補足】デーモン SDK のモック。Provider は子をそのまま描画するだけにし、
// DaemonSessionProvider ではアンマウント検知・props 記録・通知 Context の値の記録を行う。
// vi.mock はファイル先頭に巻き上げ（hoist）られ、import より前に適用される。
vi.mock('@qwen-code/web-shell/daemon-react-sdk', async () => {
  const React = await import('react');
  return {
    DAEMON_APPROVAL_MODES: ['default', 'plan', 'auto-edit', 'auto', 'yolo'],
    DaemonWorkspaceProvider: ({ children }: { children: React.ReactNode }) => {
      if (workspaceShouldThrow) throw new Error('provider boom');
      return React.createElement(React.Fragment, null, children);
    },
    DaemonSessionProvider: ({
      children,
      ...props
    }: {
      children: React.ReactNode;
    }) => {
      React.useEffect(() => () => sessionUnmounted(), []);
      sessionProviderProps.push(props);
      notificationObservers.push(useContext(TurnNotificationContext));
      notificationSettings.push(useBrowserNotificationSettings());
      return React.createElement(React.Fragment, null, children);
    },
    useWorkspace: () => ({
      capabilities: workspaceCapabilities,
      refreshCapabilities,
    }),
    useWorkspaceActions: () => ({ addWorkspace }),
  };
});
// 【補足】巨大な App 本体の代わりに、受け取った props を記録して目印の div を返すだけのモック。
vi.mock('./App', async () => {
  const React = await import('react');
  return {
    App: (props: Record<string, unknown>) => {
      appProps.push(props);
      return React.createElement('div', { 'data-testid': 'app-ok' }, 'app');
    },
  };
});
vi.mock('./components/WebShellTranscript', async () => {
  const React = await import('react');
  return {
    WebShellTranscript: () =>
      React.createElement('div', { 'data-testid': 'transcript-ok' }),
  };
});

// A variable specifier loads the TSX library entry without requiring
// allowImportingTsExtensions in this test configuration.
//
// 日本語
// import 先を変数で指定すると、このテスト設定で allowImportingTsExtensions を有効にしなくても
// .tsx のライブラリエントリを読み込める。
// 【補足】トップレベル await による動的 import。上の vi.mock が適用された状態で index.tsx を読み込む。
const indexEntry = './index.tsx';
const {
  WEB_SHELL_SETTING_ITEM_IDS,
  WebShellTranscript,
  WebShellWithProviders,
} = await import(indexEntry);

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

// 【補足】IS_REACT_ACT_ENVIRONMENT = true は「act() でラップして使うテスト環境だ」と React に伝え、
// act() 外の状態更新に警告を出させるためのフラグ。mounted は後片付け用に描画したルートを記録する。

const mounted: Array<{ root: Root; container: HTMLElement }> = [];

function render(node: React.ReactNode): HTMLElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => root.render(node));
  mounted.push({ root, container });
  return container;
}

afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
  workspaceShouldThrow = false;
  sessionUnmounted.mockClear();
  sessionProviderProps.length = 0;
  appProps.length = 0;
  notificationObservers.length = 0;
  notificationSettings.length = 0;
  workspaceCapabilities = {
    workspaceCwd: '/workspace',
    workspaces: [{ id: 'primary', cwd: '/workspace', primary: true }],
  };
  addWorkspace.mockReset();
  refreshCapabilities.mockReset();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// 【補足】settings（設定画面に表示する項目の取捨選択）が加工されずに同じオブジェクトのまま App に渡ることを検証。
it('forwards settings presentation through the public provider wrapper', async () => {
  const settings = {
    includeItems: ['setting:language', 'setting:fast-model'] as const,
    excludeItems: ['setting:fast-model'] as const,
  };
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mounted.push({ root, container });
  await act(async () => {
    root.render(<WebShellWithProviders settings={settings} />);
  });
  expect(appProps.at(-1)?.settings).toBe(settings);
});

it('re-exports the published setting item ids from the public entry', async () => {
  const { WEB_SHELL_SETTING_ITEM_IDS: direct } = await import('./settings');
  expect(WEB_SHELL_SETTING_ITEM_IDS).toBe(direct);
  expect(WEB_SHELL_SETTING_ITEM_IDS.length).toBeGreaterThan(0);
});

// 【補足】viewHidden を付けると App の表示だけを消し、DaemonSessionProvider はアンマウントしない
// （= デーモンとのセッション接続を切らない）ことを検証。ホスト側でタブ切り替え等をしても
// 会話状態を保ったまま隠せるようにするため。
it('hides the view without detaching providers through the public wrapper', async () => {
  const container = render(<WebShellWithProviders sessionId="session-1" />);
  const { root } = mounted[mounted.length - 1];
  expect(container.querySelector('[data-testid="app-ok"]')).not.toBeNull();
  await act(async () => {
    root.render(<WebShellWithProviders sessionId="session-1" viewHidden />);
  });
  expect(container.querySelector('[data-testid="app-ok"]')).toBeNull();
  expect(sessionUnmounted).not.toHaveBeenCalled();
  expect(sessionProviderProps.at(-1)?.sessionId).toBe('session-1');
  await act(async () => {
    root.render(<WebShellWithProviders sessionId="session-1" />);
  });
  expect(container.querySelector('[data-testid="app-ok"]')).not.toBeNull();
  expect(sessionUnmounted).not.toHaveBeenCalled();
});

// 【補足】WebShellWithProviders の主要な振る舞いをまとめたグループ（エラー境界、通知、
// セッション ID の受け渡し、ワークスペースの選択・固定・登録など）。
describe('WebShellWithProviders top-level boundary', () => {
  it('exports the readonly transcript entry', () => {
    const container = render(<WebShellTranscript blocks={[]} />);
    expect(
      container.querySelector('[data-testid="transcript-ok"]'),
    ).not.toBeNull();
  });

  // 【補足】通知設定（browserNotifications）を渡さなければ通知の仕組みは接続されない（undefined）。
  it('renders normally when the providers are healthy', () => {
    const container = render(<WebShellWithProviders />);
    expect(container.querySelector('[data-testid="app-ok"]')).not.toBeNull();
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(notificationObservers[0]).toBeUndefined();
    expect(notificationSettings[0]).toBeUndefined();
  });

  // 【補足】browserNotifications={{}} を渡すと通知の仕組みは接続されるが、既定では無効（enabled=false）。
  // ユーザーの許可なく通知が出ないようにするため。localStorage には保存値が無い想定（getItem → null）。
  it('connects default notifications above the session provider without enabling them', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockReturnValue(null);
    render(<WebShellWithProviders browserNotifications={{}} />);
    expect(notificationObservers[0]).toBeDefined();
    expect(notificationSettings[0]?.enabled).toBe(false);
    expect(appProps[0]).not.toHaveProperty('browserNotifications');
  });

  // 【補足】ターン完了（turn_complete）イベントを observer に流すと、appName・iconUrl で
  // ブランド化されたブラウザ通知が出ることを検証。Notification・crypto・isSecureContext は
  // stubGlobal で偽物に差し替える（jsdom には本物が無い／通知許可済みの状態を作るため）。
  // さらに props を変えて再描画しても observer は同じインスタンスのまま（作り直さない）ことも確認。
  it('delivers configured branding through the public entry and preserves its observer on updates', async () => {
    vi.spyOn(Storage.prototype, 'getItem').mockReturnValue(null);
    vi.spyOn(document, 'hasFocus').mockReturnValue(false);
    vi.stubGlobal('isSecureContext', true);
    vi.stubGlobal('crypto', webcrypto);
    const notification = vi.fn();
    vi.stubGlobal(
      'Notification',
      Object.assign(notification, { permission: 'granted' }),
    );
    render(
      <WebShellWithProviders
        browserNotifications={{
          defaultEnabled: true,
          appName: 'DataAgent',
          iconUrl: 'https://cdn.example.com/icon.png',
        }}
      />,
    );
    const observer = notificationObservers[0]!;
    observer.retain('public-entry');
    await act(async () => {
      observer.observe(
        'public-entry',
        'session',
        {
          type: 'turn_complete',
          data: {
            sessionId: 'session',
            promptId: 'first',
            stopReason: 'end_turn',
          },
        },
        false,
        { sessionTitle: 'Task', promptText: 'Request', responseText: 'Done' },
      );
      await vi.waitFor(() => expect(notification).toHaveBeenCalledOnce());
    });
    expect(notification).toHaveBeenCalledWith(
      'DataAgent · Task',
      expect.objectContaining({
        icon: 'https://cdn.example.com/icon.png',
        body: 'This turn has completed.\nPrompt: Request\nReply: Done',
      }),
    );
    act(() =>
      mounted
        .at(-1)!
        .root.render(
          <WebShellWithProviders
            browserNotifications={{ appName: 'Next App' }}
          />,
        ),
    );
    expect(notificationObservers.at(-1)).toBe(observer);
    expect(notificationSettings.at(-1)?.enabled).toBe(true);
  });

  // 【補足】通知の有効/無効を切り替えても、セッション Provider はアンマウントされない（接続が切れない）。
  it('toggles notification integration without remounting the session', () => {
    render(<WebShellWithProviders browserNotifications={{}} />);
    const observer = notificationObservers.at(-1);
    const root = mounted.at(-1)!.root;
    act(() => root.render(<WebShellWithProviders />));
    expect(notificationObservers.at(-1)).toBeUndefined();
    expect(notificationSettings.at(-1)).toBeUndefined();
    act(() => root.render(<WebShellWithProviders browserNotifications={{}} />));
    expect(notificationObservers.at(-1)).toBe(observer);
    expect(sessionUnmounted).not.toHaveBeenCalled();
  });

  // 【補足】ここから数件は DaemonSessionProvider に渡す props の検証。既定ではセッション ID 無し
  // （新規の空セッション）で、Git ブランチやスキルの先読み（prefetch）は行わない。
  it('starts on an empty session by default', () => {
    render(<WebShellWithProviders />);
    expect(sessionProviderProps[0]).toMatchObject({
      sessionId: undefined,
      prefetchGitBranch: false,
      prefetchSkills: false,
    });
    expect(sessionProviderProps[0]).not.toHaveProperty('deferSessionCreation');
  });

  it('passes controlled sessionId to the daemon session provider', () => {
    render(<WebShellWithProviders sessionId="session-2" />);
    expect(sessionProviderProps[0]).toMatchObject({
      sessionId: 'session-2',
    });
  });

  it('passes explicit undefined sessionId to the daemon session provider', () => {
    render(<WebShellWithProviders sessionId={undefined} />);
    expect(sessionProviderProps[0]).toHaveProperty('sessionId', undefined);
  });

  // 【補足】restartSseOnPrompt（プロンプト送信のたびに SSE = Server-Sent Events のイベント
  // ストリームを張り直す）は明示指定したときだけ有効になり、Provider と App の両方に伝わる。
  it('enables prompt SSE restarts only when explicitly requested', () => {
    render(<WebShellWithProviders restartSseOnPrompt />);
    expect(sessionProviderProps[0]).toMatchObject({
      restartEventStreamOnPrompt: true,
    });
    expect(appProps[0]).toMatchObject({ restartSseOnPrompt: true });
  });

  // 【補足】ワークスペース関連の用語:
  // - workspaceCwd / workspaceId: 初期選択するワークスペース（ユーザーは UI で変更できる）。
  // - lockWorkspaceCwd: そのワークスペースに固定（lock）し、UI で変更させない。
  // 登録済みのパスなら addWorkspace（デーモンへの新規登録）は呼ばない。
  // このテストは id と cwd の両方を指定したとき cwd が優先され、固定はされないことを検証。
  it('selects a registered workspace by path without locking the UI', () => {
    workspaceCapabilities = {
      workspaces: [
        { id: 'primary', cwd: '/workspace', primary: true },
        { id: 'secondary', cwd: '/work/secondary', primary: false },
      ],
    };

    render(
      <WebShellWithProviders
        workspaceId="primary"
        workspaceCwd="/work/secondary"
      />,
    );

    expect(addWorkspace).not.toHaveBeenCalled();
    expect(sessionProviderProps[0]).toMatchObject({
      workspaceCwd: '/work/secondary',
    });
    expect(appProps[0]?.lockedWorkspaceCwd).toBeUndefined();
  });

  it('initializes an unlocked workspace selector from workspace id', () => {
    workspaceCapabilities = {
      workspaces: [
        { id: 'primary', cwd: '/workspace', primary: true },
        { id: 'secondary', cwd: '/work/secondary', primary: false },
      ],
    };

    render(<WebShellWithProviders workspaceId="secondary" />);

    expect(sessionProviderProps[0]).toMatchObject({
      workspaceCwd: '/work/secondary',
    });
    expect(appProps[0]).toMatchObject({
      initialSelectedWorkspaceCwd: '/work/secondary',
    });
    expect(appProps[0]?.lockedWorkspaceCwd).toBeUndefined();
  });

  // 【補足】固定していない未知のパスは勝手に登録せず、「Workspace not found」を表示する。
  // 固定（lock）の場合だけホストの意思とみなして登録する（後述のテスト）という使い分け。
  it('does not register an unknown unlocked workspace path', () => {
    const container = render(
      <WebShellWithProviders workspaceCwd="/work/missing" />,
    );

    expect(addWorkspace).not.toHaveBeenCalled();
    expect(sessionProviderProps).toHaveLength(0);
    expect(container.textContent).toContain('Workspace not found');
  });

  it('locks directly to an already registered workspace path', () => {
    workspaceCapabilities = {
      workspaces: [
        { id: 'primary', cwd: '/workspace', primary: true },
        { id: 'secondary', cwd: '/work/secondary', primary: false },
      ],
    };

    render(<WebShellWithProviders lockWorkspaceCwd="/work/secondary" />);

    expect(addWorkspace).not.toHaveBeenCalled();
    expect(sessionProviderProps[0]).toMatchObject({
      workspaceCwd: '/work/secondary',
    });
    expect(appProps[0]).toMatchObject({
      lockedWorkspaceCwd: '/work/secondary',
    });
  });

  it('locks to the primary workspace without registering it again', () => {
    render(<WebShellWithProviders lockWorkspaceCwd="/workspace" />);

    expect(addWorkspace).not.toHaveBeenCalled();
    expect(sessionProviderProps[0]).toMatchObject({
      workspaceCwd: '/workspace',
    });
    expect(appProps[0]).toMatchObject({
      lockedWorkspaceCwd: '/workspace',
    });
  });

  // 【補足】古い/単一ワークスペースのデーモンは workspaces 一覧を返さず workspaceCwd だけを返す。
  // その場合も workspaceCwd を主（primary）ワークスペースとして認識できることを検証。
  it('recognizes the primary path when single-workspace capabilities omit workspaces', () => {
    workspaceCapabilities = { workspaceCwd: '/workspace' };

    render(<WebShellWithProviders lockWorkspaceCwd="/workspace" />);

    expect(addWorkspace).not.toHaveBeenCalled();
    expect(sessionProviderProps[0]).toMatchObject({
      workspaceCwd: '/workspace',
    });
    expect(appProps[0]).toMatchObject({
      lockedWorkspaceCwd: '/workspace',
      lockedWorkspaceCapability: expect.objectContaining({
        cwd: '/workspace',
        primary: true,
      }),
    });
  });

  it('selects the primary path without locking when workspaces are omitted', () => {
    workspaceCapabilities = { workspaceCwd: '/workspace' };

    render(<WebShellWithProviders workspaceCwd="/workspace" />);

    expect(addWorkspace).not.toHaveBeenCalled();
    expect(sessionProviderProps[0]).toMatchObject({
      workspaceCwd: '/workspace',
    });
    expect(appProps[0]?.lockedWorkspaceCwd).toBeUndefined();
  });

  // 【補足】固定先が未登録なら、描画前に addWorkspace(path, { persist: true }) で永続登録し、
  // 登録中は role="status"（読み込み中表示）を出す。登録後はデーモンが返した正規化済みパス
  // （'/work/../work/secondary' → '/canonical/secondary'）を使うことを検証。
  it('registers a missing workspace persistently before rendering', async () => {
    addWorkspace.mockResolvedValue({
      id: 'secondary',
      cwd: '/canonical/secondary',
      primary: false,
      trusted: true,
      persisted: true,
    });

    const container = render(
      <WebShellWithProviders lockWorkspaceCwd="/work/../work/secondary" />,
    );
    expect(container.querySelector('[role="status"]')).not.toBeNull();

    await act(async () => {
      await addWorkspace.mock.results[0]?.value;
    });

    expect(addWorkspace).toHaveBeenCalledTimes(1);
    expect(addWorkspace).toHaveBeenCalledWith('/work/../work/secondary', {
      persist: true,
    });
    expect(sessionProviderProps.at(-1)).toMatchObject({
      workspaceCwd: '/canonical/secondary',
    });
    expect(appProps.at(-1)).toMatchObject({
      lockedWorkspaceCwd: '/canonical/secondary',
    });
  });

  // 【補足】登録後のワークスペース一覧の再取得（refreshCapabilities）が失敗しても、
  // addWorkspace が返した情報で固定ワークスペースを使い続けられることを検証。
  it('keeps the registered workspace available when capabilities refresh fails', async () => {
    addWorkspace.mockResolvedValue({
      id: 'secondary',
      cwd: '/work/secondary',
      primary: false,
      trusted: true,
      persisted: true,
    });
    refreshCapabilities.mockRejectedValue(new Error('offline'));

    render(<WebShellWithProviders lockWorkspaceCwd="/work/secondary" />);
    await act(async () => {
      await addWorkspace.mock.results[0]?.value;
      await Promise.resolve();
    });

    expect(appProps.at(-1)).toMatchObject({
      lockedWorkspaceCwd: '/work/secondary',
      lockedWorkspaceCapability: expect.objectContaining({
        id: 'secondary',
        cwd: '/work/secondary',
      }),
    });
  });

  // 【補足】競合状態（race condition）のテスト。/a の登録中に固定先を /b に変えた場合、
  // 後から返ってきた /a の結果は無視し（App はまだ描画されない）、/b の結果だけを採用する。
  // resolveA / resolveB で Promise の完了タイミングをテスト側から制御している。
  it('ignores an older registration response after the locked path changes', async () => {
    let resolveA!: (workspace: {
      id: string;
      cwd: string;
      primary: boolean;
      persisted: true;
    }) => void;
    let resolveB!: typeof resolveA;
    addWorkspace.mockImplementation((cwd: string) => {
      return new Promise((resolve) => {
        if (cwd === '/a') resolveA = resolve;
        else resolveB = resolve;
      });
    });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    act(() => root.render(<WebShellWithProviders lockWorkspaceCwd="/a" />));
    act(() => root.render(<WebShellWithProviders lockWorkspaceCwd="/b" />));

    await act(async () => {
      resolveA({ id: 'a', cwd: '/a', primary: false, persisted: true });
      await Promise.resolve();
    });
    expect(appProps).toHaveLength(0);

    await act(async () => {
      resolveB({ id: 'b', cwd: '/b', primary: false, persisted: true });
      await Promise.resolve();
    });
    expect(sessionProviderProps.at(-1)).toMatchObject({ workspaceCwd: '/b' });
    expect(appProps.at(-1)).toMatchObject({ lockedWorkspaceCwd: '/b' });
    expect(refreshCapabilities).toHaveBeenCalledTimes(1);
  });

  it('forwards the brand prop and its resolution callback to the shell', () => {
    const brand = { name: 'QiuQiu Code' };
    const onBrandResolved = vi.fn();

    render(
      <WebShellWithProviders brand={brand} onBrandResolved={onBrandResolved} />,
    );

    expect(appProps.at(-1)).toMatchObject({ brand, onBrandResolved });
  });

  // 【補足】Provider 内部の例外を最上位のエラー境界が受け止め、画面全体が真っ白になる代わりに
  // 「Something went wrong」の復旧用画面（role="alert"）を表示することを検証。
  // console.error は React が出すエラーログでテスト出力が汚れないよう黙らせている。
  it('catches a daemon-provider render crash instead of white-screening', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    workspaceShouldThrow = true;
    const container = render(<WebShellWithProviders />);
    // The boundary is outside the providers, so the provider throw degrades to
    // the recoverable fallback rather than unmounting the whole root.
    // （訳）境界が Provider の外側にあるので、Provider の例外はルート全体のアンマウントではなく、
    // 復旧可能なフォールバック表示に格下げされる。
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'Something went wrong',
    );
    expect(container.querySelector('[data-testid="app-ok"]')).toBeNull();
  });
});

// 【補足】modelManagement（モデルの追加・削除を許可するか）が同じオブジェクトのまま App に渡ることを検証。
it('forwards model management through the public provider wrapper', async () => {
  const modelManagement = { allowAdd: false, allowDelete: false };
  render(<WebShellWithProviders modelManagement={modelManagement} />);
  expect(appProps.at(-1)?.modelManagement).toBe(modelManagement);
});
