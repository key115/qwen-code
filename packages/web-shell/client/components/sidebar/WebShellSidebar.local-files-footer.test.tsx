// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, type Root } from 'react';
import { createRoot } from 'react-dom/client';
import { StandaloneContext } from '../../config/standalone';
import {
  connectDesktopRelay,
  disconnectDesktopRelay,
  probeDesktopRelay,
} from '../../desktop-relay/desktop-relay-client';
import type { WebShellSidebarFooterItem } from './WebShellSidebar';
import {
  DAEMON_APPROVAL_MODES,
  createSidebarMocks,
  installSidebarDomShims,
  sidebarSessionPage,
  staticSidebarSessionCatalogQuery,
} from '../../test/sidebarHarness';

// 【補足】このファイルの役割: Web Shell サイドバー（WebShellSidebar.tsx）のフッターにある 2 つの入口
// 「Local files」（LocalFilesControl: ブラウザで選んだ手元のフォルダをデーモンに渡す機能）と
// 「Use this computer」（DesktopRelayControl: 手元 PC のデスクトップリレーをセッションにつなぐ機能）の
// 表示条件と安全性を検証するテスト。主な観点:
//   1. 通常ブラウザでは表示、デスクトップアプリ（Tauri シェル）では既定で非表示、ただし明示設定なら表示
//   2. デスクトップリレーはデーモンが 'client_mcp_over_ws' 機能を広告したときだけ表示
//   3. 接続先デーモンがページと別オリジン（リモート）なら両方とも出さない（手元の情報をリモートに渡さない）
//   4. 承認待ち中にセッションを切り替えたら要求を中断（AbortSignal）し、遅れて届いた結果を無視する
// 実装側の判定は WebShellSidebar.tsx の `footerItems.has(...) && isPageOriginDaemon(workspace.baseUrl)`。
//
// 【補足】workspaceBaseUrl: '' と capabilities: undefined で「機能未広告のデーモン」を初期状態にする。
const mocks = createSidebarMocks({
  workspaceBaseUrl: '',
  connection: { capabilities: undefined },
});
const { connection, workspace } = mocks;

// Counts every mount of the browser-local bridge hook. The sidebar gate is the
// only thing between a remote daemon and a client directory, so pin the hook
// itself and not just the absent trigger: a refactor that hoisted the hook out
// of LocalFilesControl would keep the trigger assertions green while the bridge
// registered for a remote daemon.
//
// 日本語
// ブラウザローカルのブリッジ用フック（useLocalFilesBridge）がマウントされた回数を数える。
// リモートのデーモンとクライアント側ディレクトリの間を隔てるのはサイドバーの表示条件（ゲート）だけなので、
// 「ボタンが無い」ことだけでなくフック自体が呼ばれないことを固定する。もしリファクタリングでフックを
// LocalFilesControl の外へ持ち上げると、ボタンの有無のアサーションは通ったままなのに、
// リモートのデーモンに対してブリッジが登録されてしまう、という事故を防ぐため。
// 【補足】vi.hoisted() で作った値は vi.mock と一緒にファイル先頭へ巻き上げられるので、
// モックファクトリ内から安全に参照できる。
const bridgeHookCalls = vi.hoisted(() => ({ count: 0 }));

// 【補足】デスクトップリレーのクライアント（手元 PC の 127.0.0.1 へ HTTP する関数群）は、
// 本物の実装をベースに（importOriginal）通信する 3 関数だけ vi.fn() に差し替える。
// 各テストで戻り値を設定し、呼ばれたか・どんな AbortSignal を受け取ったかを検証する。
vi.mock('../../desktop-relay/desktop-relay-client', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  probeDesktopRelay: vi.fn(),
  connectDesktopRelay: vi.fn(),
  disconnectDesktopRelay: vi.fn(),
}));

// 【補足】本物のフックは WebSocket 接続やディレクトリハンドル復元を行うので、呼び出し回数を数えるだけの
// アイドル状態スタブに置き換える。
vi.mock('../../local-files/useLocalFilesBridge', () => ({
  useLocalFilesBridge: () => {
    bridgeHookCalls.count += 1;
    return {
      status: { phase: 'idle', blocker: null },
      connect: vi.fn(),
      disconnect: vi.fn(),
    };
  },
}));

// 【補足】デーモン接続系フックとセッションカタログ系フックは共通ハーネス（test/sidebarHarness.ts）の
// モックに委譲する。ファクトリ内では mocks をアロー関数経由で遅延参照する（巻き上げ対策）。
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  DAEMON_APPROVAL_MODES,
  useConnection: () => mocks.connection,
  useActions: () => mocks.actions,
  useWorkspace: () => mocks.workspace,
  useWorkspaceActions: () => mocks.workspaceActions,
  useChannels: () => mocks.channels,
  useSessions: (options?: { archiveState?: string; group?: string }) =>
    sidebarSessionPage(mocks, options),
}));

vi.mock('../../session-catalog/session-catalog-hooks', () => ({
  useWebShellSessions: (options?: { archiveState?: string; group?: string }) =>
    sidebarSessionPage(mocks, options),
  useSessionCatalogController: () => ({
    refreshQueries: mocks.refreshSessionCatalogQueries,
    invalidateWorkspace: vi.fn(),
    refreshWorkspace: vi.fn(),
    renamed: vi.fn(),
  }),
  useSessionCatalogPolling: () => undefined,
  useSessionCatalogQuery: () => staticSidebarSessionCatalogQuery(),
  useSessionCatalogQueries: mocks.useSessionCatalogQueries,
}));

// 【補足】モック登録後に動的 import（トップレベル await）して、モック済み依存で読み込ませる。
const { I18nProvider } = await import('../../i18n');
const { WebShellSidebar } = await import('./WebShellSidebar');

installSidebarDomShims();

const LOCAL_FILES_LABEL = 'Local files';
const DESKTOP_RELAY_LABEL = 'Use this computer';

let root: Root;
let container: HTMLDivElement;

// 【補足】サイドバーを描画する。footer でフッター項目を明示指定でき（未指定なら既定値）、
// standalone は StandaloneContext（Web Shell 単体ページとして動いているか、他アプリ埋め込みか）を切り替える。
// 同じ root に再度 render すると props/モック変更を反映した再描画になる。
function renderSidebar(
  footer?: {
    items: readonly WebShellSidebarFooterItem[];
  },
  standalone = false,
) {
  act(() => {
    root.render(
      <StandaloneContext.Provider value={standalone}>
        <I18nProvider language="en">
          <WebShellSidebar
            collapsed={false}
            onCollapsedChange={() => {}}
            onOpenSettings={() => {}}
            onOpenDaemonStatus={() => {}}
            onOpenScheduledTasks={() => {}}
            onOpenWorkflows={() => {}}
            onOpenGoals={() => {}}
            onOpenSessions={() => {}}
            onOpenSplitView={() => {}}
            onNewSession={() => false}
            onLoadSession={vi.fn()}
            onError={() => {}}
            footer={footer}
          />
        </I18nProvider>
      </StandaloneContext.Provider>,
    );
  });
}

function localFilesTrigger(): HTMLElement | null {
  return container.querySelector(`button[aria-label="${LOCAL_FILES_LABEL}"]`);
}

function desktopRelayTrigger(): HTMLElement | null {
  return container.querySelector(`button[aria-label="${DESKTOP_RELAY_LABEL}"]`);
}

// 【補足】window.__TAURI__ の有無でデスクトップアプリ（Tauri 製シェル）内かどうかを擬似的に切り替える。
// 実装側の isDesktopShell()（utils/externalOpen）がこのグローバルを見て既定のフッター項目を変える。
function setDesktopShell(enabled: boolean) {
  const win = window as unknown as { __TAURI__?: unknown };
  if (enabled) {
    win.__TAURI__ = { core: { invoke: vi.fn().mockResolvedValue(undefined) } };
  } else {
    delete win.__TAURI__;
  }
}

// 【補足】既定状態: デーモンはページと同一オリジン、機能未広告、リレーは未インストール（missing）、
// セッション未選択、通常ブラウザ。各テストは必要な部分だけ上書きする。
beforeEach(() => {
  window.localStorage.clear();
  workspace.baseUrl = window.location.origin;
  workspace.capabilities = undefined;
  vi.mocked(probeDesktopRelay)
    .mockReset()
    .mockResolvedValue({ kind: 'missing' });
  vi.mocked(disconnectDesktopRelay).mockReset().mockResolvedValue(true);
  vi.mocked(connectDesktopRelay).mockReset();
  connection.sessionId = null;
  bridgeHookCalls.count = 0;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  setDesktopShell(false);
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
  vi.unstubAllGlobals();
  setDesktopShell(false);
});

// 【補足】「Local files」入口の既定表示ルール: 通常ブラウザでは既定表示、デスクトップシェルでは
// 既定非表示（デスクトップ版は別手段でローカルファイルを扱えるため【推測】）、ホストが明示指定すれば表示。
describe('local files footer entry', () => {
  it('is offered by default in a plain browser', () => {
    renderSidebar();
    expect(localFilesTrigger()).not.toBeNull();
  });

  it('is hidden by default inside the desktop shell', () => {
    setDesktopShell(true);
    renderSidebar();
    expect(localFilesTrigger()).toBeNull();
  });

  it('stays reachable in the desktop shell when explicitly configured', () => {
    setDesktopShell(true);
    renderSidebar({ items: ['localFiles'] });
    expect(localFilesTrigger()).not.toBeNull();
  });
});

describe('desktop relay footer entry', () => {
  // 【補足】接続承認待ちの間にセッションが切り替わった場合の競合（race）対策を検証する。
  // 手順:
  //   1. セキュアコンテキスト・機能広告ありの状態で、リレーは ready を返すようにする
  //   2. connectDesktopRelay は解決しない Promise を返し、resolve 関数を finish に保存（承認待ちを再現）
  //   3. 「Connect this computer」を押し、第 3 引数の AbortSignal を取り出す（まだ中断されていない）
  //   4. sessionId を変えて再描画 → signal が aborted になる（古いセッション向けの要求を取り消す）
  //   5. その後に古い結果（denied）が届いても「拒否されました」表示は出ない（遅延結果を無視）
  // 無いと困ること: 別セッションの承認結果が今のセッションの UI に誤表示/誤適用される。
  it('cancels pending approval on a session switch and ignores its late result', async () => {
    vi.stubGlobal('isSecureContext', true);
    workspace.capabilities = { features: ['client_mcp_over_ws'] };
    connection.sessionId = 'requesting-session';
    vi.mocked(probeDesktopRelay).mockResolvedValue({
      kind: 'ready',
      version: '0.1.7',
    });
    let finish!: (value: { ok: false; code: string }) => void;
    vi.mocked(connectDesktopRelay).mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    renderSidebar();
    await act(async () => desktopRelayTrigger()?.click());
    const connect = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Connect this computer',
    );
    expect(connect).toBeDefined();
    await act(async () => connect?.click());
    const signal = vi.mocked(connectDesktopRelay).mock.calls[0]?.[2];
    expect(signal?.aborted).toBe(false);
    connection.sessionId = 'new-session';
    renderSidebar();
    expect(signal?.aborted).toBe(true);
    await act(async () => finish({ ok: false, code: 'denied' }));
    expect(document.body.textContent).not.toContain('The request was declined');
  });

  // 【補足】既に接続中（active.phase: 'connected'）のリレーがある状態で、機能を広告しないデーモンに
  // 切り替わっても、入口は消えず「Disconnect」で取り消せることを確認する。
  // 入口を即座に隠すと、生きている接続をユーザーが切断できなくなるため。
  // 切断後（probe が active なしを返す）は入口が消える。
  it('keeps a live relay revocable after switching to an unsupported daemon', async () => {
    workspace.capabilities = { features: ['client_mcp_over_ws'] };
    vi.mocked(probeDesktopRelay).mockResolvedValue({
      kind: 'ready',
      version: '0.1.6',
      active: {
        sessionId: 'approved-session',
        daemonUrl: workspace.baseUrl,
        phase: 'connected',
      },
    });
    renderSidebar();
    await act(async () => desktopRelayTrigger()?.click());
    workspace.capabilities = { features: [] };
    renderSidebar();
    expect(desktopRelayTrigger()).not.toBeNull();
    const disconnect = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Disconnect',
    );
    expect(disconnect).toBeDefined();
    vi.mocked(probeDesktopRelay).mockResolvedValue({
      kind: 'ready',
      version: '0.1.6',
    });
    await act(async () => disconnect?.click());
    expect(disconnectDesktopRelay).toHaveBeenCalledOnce();
    expect(desktopRelayTrigger()).toBeNull();
  });

  // 【補足】'client_mcp_over_ws'（クライアント側ツールを WebSocket 経由の MCP でデーモンに提供する
  // 逆方向チャネル）をデーモンが広告するまで入口を出さず、リレーへの probe も行わないこと。
  // 非対応デーモンで無駄に 127.0.0.1 へアクセスしないため。
  it('is hidden until the daemon advertises the reverse tool channel', () => {
    renderSidebar();
    expect(desktopRelayTrigger()).toBeNull();
    expect(probeDesktopRelay).not.toHaveBeenCalled();

    workspace.capabilities = { features: ['client_mcp_over_ws'] };
    renderSidebar();
    expect(desktopRelayTrigger()).not.toBeNull();
  });

  // 【補足】ホストが footer.items に 'desktopRelay' を明示した場合は、機能広告が無くても表示する
  // （実装の showWhenIdle 条件）。
  it('stays available when a host explicitly configures it', () => {
    renderSidebar({ items: ['desktopRelay'] });
    expect(desktopRelayTrigger()).not.toBeNull();
  });

  it('is hidden by default inside the desktop shell', () => {
    setDesktopShell(true);
    workspace.capabilities = { features: ['client_mcp_over_ws'] };
    renderSidebar();
    expect(desktopRelayTrigger()).toBeNull();
  });

  // 【補足】選択中のデーモンがページと別オリジン（リモート）なら、機能広告があっても入口を出さず
  // probe もしない。手元 PC の操作をリモートのデーモンに渡さないためのセキュリティ上のゲート。
  it('is withheld when the selected daemon is not the page origin', () => {
    workspace.baseUrl = 'https://remote.example';
    workspace.capabilities = { features: ['client_mcp_over_ws'] };
    renderSidebar();
    expect(desktopRelayTrigger()).toBeNull();
    expect(probeDesktopRelay).not.toHaveBeenCalled();
  });
});

// 【補足】リモートのデーモンに対しては、単体ページ（standalone=true）でも埋め込み（false）でも
// Local files を出さず、ブリッジ用フックも一度も実行されないことを確認する。
// 最後に同一オリジンへ戻すと表示され、フックも実行される（ゲートが正しく開く側の確認）。
it('withholds browser-local files on a remote daemon for standalone and embedded hosts alike', () => {
  workspace.baseUrl = 'https://remote.example';
  renderSidebar(undefined, true);
  expect(localFilesTrigger()).toBeNull();
  // The gate keys on the connected daemon's origin, never on how the page is
  // hosted, so an embedded shell pointed at a remote daemon withholds the
  // bridge too — a client directory must not be handed to a remote daemon.
  // ゲートはページのホスト形態ではなく、接続先デーモンのオリジンで判定する。そのため
  // リモートのデーモンを指す埋め込みシェルでもブリッジを出さない。クライアントのディレクトリを
  // リモートのデーモンに渡してはならない。
  renderSidebar();
  expect(localFilesTrigger()).toBeNull();
  // Not merely hidden: the bridge hook never ran, so nothing registered,
  // opened a WebSocket, or restored a directory handle for that origin.
  // `https://` matters here — a remote secure context is exactly the case
  // where the File System Access API would otherwise be available.
  // 単に非表示なだけではない: ブリッジ用フックは一度も実行されていないので、そのオリジン向けに
  // 登録・WebSocket 接続・ディレクトリハンドル復元のどれも起きていない。
  // ここで `https://` であることが重要 — リモートでもセキュアコンテキストなら、本来は
  // File System Access API（ブラウザからローカルフォルダを読み書きする API）が使えてしまうケースだから。
  expect(bridgeHookCalls.count).toBe(0);
  workspace.baseUrl = window.location.origin;
  renderSidebar(undefined, true);
  expect(localFilesTrigger()).not.toBeNull();
  expect(bridgeHookCalls.count).toBeGreaterThan(0);
});
