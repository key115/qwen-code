// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  DaemonWorkspaceStatus,
  WebShellProps,
  WebShellWorkspaceDirectoryPicker,
} from './index';
import { StandaloneContext } from './config/standalone';

// 【補足】このファイルの役割: Web Shell の「既存ワークスペースを開く」ダイアログ
// （components/dialogs/AddWorkspaceDialog.tsx）にある「Browse…」ボタンのフォルダ選択の挙動を、
// 公開エントリ（index.tsx の WebShell / WebShellWithProviders）経由で結合テストする。
// フォルダ選択の手段は 2 つある:
//   - ホストピッカー（host picker）: Web Shell を埋め込むアプリが onPickWorkspaceDirectory プロップで渡す関数
//     （型は customization.tsx の WebShellWorkspaceDirectoryPicker）
//   - ネイティブピッカー（native picker）: デーモンが 'native_directory_picker' 機能を持つ場合に、
//     デーモン側（同じマシン）の OS ダイアログを開く API（actions.pickWorkspaceDirectory）
// 主な検証点:
//   1. ホストピッカーがあればそれを優先し、失敗やキャンセルでもネイティブへ勝手にフォールバックしない
//   2. Browse はパス入力欄を埋めるだけで、ワークスペース登録（addWorkspace）は「Add」押下時のみ
//   3. 接続先が変わったら実行中のピッカーを AbortSignal で中断し、遅れて届いた結果を無視する
// App.tsx は巨大なので、重い子コンポーネントやデーモン SDK のフックはモックに置き換えている。

// 【補足】vi.hoisted() は、vi.mock() のファクトリから参照する共有状態を作るための仕組み。
// vi.mock() はファイル先頭へ巻き上げ（hoist）られて import より前に実行されるため、
// 通常の const 変数はまだ初期化されておらず参照できない。vi.hoisted() 内で作った値なら参照できる。
// ここではデーモン接続（workspace）・操作関数（actions）・セッション操作（sessionActions）などの
// 偽物をまとめて作り、各テストで書き換えて条件を変える。
const state = vi.hoisted(() => {
  const empty: never[] = [];
  const qualifiedClient = {
    workspaceGit: vi.fn().mockResolvedValue({ branch: 'main' }),
    workspaceSkills: vi.fn().mockResolvedValue({ skills: [] }),
  };
  const client = {
    workspaceByCwd: vi.fn(() => qualifiedClient),
    listWorkspaceSessions: vi.fn().mockResolvedValue([]),
    runtimeStopOptions: vi.fn(),
  };
  const primary = {
    id: 'primary',
    cwd: '/project',
    primary: true,
    trusted: true,
  };
  const workspace = {
    baseUrl: '',
    status: 'connected' as DaemonWorkspaceStatus,
    workspaceCwd: '/project',
    client,
    capabilities: {
      workspaceCwd: '/project',
      features: ['dynamic_workspace_registration'],
      workspaces: [primary],
    },
    refreshCapabilities: vi.fn(),
    refreshBrand: vi.fn(),
  };
  return {
    empty,
    primary,
    workspace,
    connection: {
      status: 'connected',
      sessionId: undefined,
      clientId: 'client',
      workspaceCwd: '/project',
      models: [],
      commands: [],
      skills: [],
      capabilities: { qwenCodeVersion: 'test', features: [] },
      loadingTranscript: false,
      catchingUp: false,
    },
    actions: {
      addWorkspace: vi.fn(),
      suggestWorkspacePaths: vi.fn().mockResolvedValue({
        dir: '/',
        sep: '/',
        suggestions: [],
        truncated: false,
      }),
      pickWorkspaceDirectory: vi.fn(),
      loadSkillsStatus: vi.fn().mockResolvedValue({ skills: [] }),
      loadProviders: vi.fn().mockResolvedValue({ current: null }),
      loadPreflight: vi.fn().mockResolvedValue(null),
      loadEnv: vi.fn().mockResolvedValue(null),
      loadMcpStatus: vi.fn().mockResolvedValue({ servers: [] }),
    },
    sessionActions: {
      clearSession: vi.fn().mockResolvedValue(undefined),
      refreshCommands: vi.fn().mockResolvedValue(undefined),
      setDaemonActivePrompt: vi.fn(),
      listSources: vi.fn().mockResolvedValue({ revision: 0, sources: [] }),
      loadArtifacts: vi.fn().mockResolvedValue({ artifacts: [] }),
    },
    signals: {},
  };
});

// 【補足】デーモン接続用の React SDK をモック化する。実物の export はそのまま残しつつ（...actual）、
// 接続状態や操作を返すフック（useWorkspace, useWorkspaceActions など）だけを state の偽物に差し替える。
// Provider は子要素をそのまま返すだけにして、実際のデーモン接続を行わないようにしている。
vi.mock('@qwen-code/web-shell/daemon-react-sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./daemon-react-sdk')>();
  const { createDaemonTranscriptStore } = await import('@qwen-code/sdk/daemon');
  const store = createDaemonTranscriptStore();
  const ownerGuard = { capture: () => ({ isCurrent: () => true }) };
  const provider = ({ children }: { children: ReactNode }) => children;
  return {
    ...actual,
    DaemonWorkspaceProvider: provider,
    DaemonSessionProvider: provider,
    useWorkspace: () => state.workspace,
    useWorkspaceActions: () => state.actions,
    useConnection: () => state.connection,
    useActions: () => state.sessionActions,
    useTranscriptStore: () => store,
    useTranscriptBlocks: () => state.empty,
    useTranscriptHistory: () => ({
      hasMore: false,
      loading: false,
      loadMore: vi.fn(),
      release: vi.fn(),
    }),
    useStreamingState: () => 'idle',
    useSettings: () => ({
      settings: state.empty,
      loading: false,
      reload: vi.fn(),
      setValue: vi.fn(),
    }),
    useProviders: () => ({
      providers: state.empty,
      loading: false,
      reload: vi.fn(),
    }),
    useSessionNotices: () => ({ notices: state.empty, dismissNotice: vi.fn() }),
    useDaemonSessionOwnerGuard: () => ownerGuard,
    useDaemonFollowupSuggestion: () => ({
      followupState: null,
      clear: vi.fn(),
      onAcceptFollowup: vi.fn(),
      onDismissFollowup: vi.fn(),
    }),
    useWorkspaceEventSignals: () => state.signals,
  };
});
// 【補足】以下はテスト対象と無関係で、jsdom 上では重い・動かない部品（ターミナル描画の xterm、
// トランスクリプト表示、サイドバー等）を null を返すダミーに置き換えるモック。
vi.mock('./daemon/session/DaemonSessionProvider', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('./daemon/session/DaemonSessionProvider')
  >()),
  useDaemonPromptSettled: () => undefined,
}));
vi.mock('./hooks/useMessageNavigation', () => ({
  useMessageNavigation: () => vi.fn(),
}));
vi.mock('./hooks/useQueuedPrompts', () => ({
  useQueuedPrompts: () => ({
    queuedPrompts: state.empty,
    queuedTexts: state.empty,
    clearQueuedPrompts: vi.fn(),
  }),
}));
vi.mock('./hooks/useBackgroundTasks', () => ({
  useBackgroundTasks: () => state.empty,
}));
vi.mock('./components/ConversationSearch', () => ({
  ConversationSearch: () => null,
}));
vi.mock('@xterm/xterm', () => ({ Terminal: class {} }));
vi.mock('./components/TranscriptViewport', () => ({
  TranscriptViewport: () => null,
}));
vi.mock('./components/WelcomeHeader', () => ({ WelcomeHeader: () => null }));
vi.mock('./components/sidebar/WebShellSidebar', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('./components/sidebar/WebShellSidebar')
  >()),
  WebShellSidebar: () => null,
}));
// 【補足】ChatEditor（入力欄）は最小限の偽物にする。
// 「Open existing workspace」ボタンでダイアログを開くきっかけを作り、
// 現在選択中のワークスペースの cwd を <output data-testid="selected-workspace"> に表示して検証に使う。
vi.mock('./components/ChatEditor', () => ({
  ChatEditor: ({
    onOpenExistingWorkspace,
    selectedWorkspaceCwd,
  }: {
    onOpenExistingWorkspace?: () => void;
    selectedWorkspaceCwd?: string;
  }) => (
    <div>
      <button onClick={onOpenExistingWorkspace}>Open existing workspace</button>
      <output data-testid="selected-workspace">
        {selectedWorkspaceCwd ?? '/project'}
      </output>
    </div>
  ),
}));

// 【補足】モック登録後に公開エントリを動的 import する（トップレベル await は ESM で使える構文）。
// パスを変数経由にしているのは【推測】静的解析で import が巻き上げ・型解決されるのを避けるため。
const entry = './index.tsx';
const { WebShell, WebShellWithProviders } = await import(entry);
let root: Root;
let container: HTMLDivElement;

// 【補足】各テストの初期状態: 接続済み、同一オリジン（baseUrl が空）、primary ワークスペースのみ、
// ネイティブピッカーは '/native' を返す。テストが features に push した変更もここで元に戻す。
beforeEach(() => {
  vi.clearAllMocks();
  state.actions.addWorkspace.mockReset();
  state.workspace.baseUrl = '';
  state.workspace.status = 'connected';
  state.workspace.capabilities = {
    workspaceCwd: '/project',
    features: ['dynamic_workspace_registration'],
    workspaces: [state.primary],
  };
  state.workspace.refreshCapabilities.mockImplementation(
    async () => state.workspace.capabilities,
  );
  state.actions.pickWorkspaceDirectory.mockResolvedValue({
    selected: true,
    path: '/native',
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  window.localStorage.clear();
  window.sessionStorage.clear();
});

// 【補足】Web Shell を描画するヘルパー。
// providers=true なら SDK の Provider 込みの WebShellWithProviders、false なら WebShell 本体を描画する
// （どちらの公開エントリでも同じ挙動になることを確認するため）。
// standalone=true は単体起動モード（StandaloneContext）で、接続先コンピューターの切り替え UI が出る。
async function render(
  props: WebShellProps = {},
  providers = true,
  standalone = false,
) {
  await act(async () => {
    root.render(
      <StandaloneContext.Provider value={standalone}>
        {providers ? (
          <WebShellWithProviders language="en" {...props} />
        ) : (
          <WebShell language="en" {...props} />
        )}
      </StandaloneContext.Provider>,
    );
  });
}
// 【補足】表示テキストでボタンを探す・クリックする小道具と、ダイアログのパス入力欄を取得する関数。
function button(label: string) {
  return [...document.querySelectorAll<HTMLButtonElement>('button')].find(
    (b) => b.textContent === label,
  );
}
async function click(label: string) {
  const target = button(label);
  expect(target, `button ${label}`).toBeDefined();
  await act(async () => target!.click());
}
const pathInput = () =>
  document.querySelector<HTMLInputElement>('#add-workspace-path')!;

describe('public host workspace directory picker', () => {
  // 【補足】ネイティブピッカー非対応（headless）のデーモンでも、ホストピッカーがあれば Browse でき、
  // 選んだパスが入力欄に入ることを、Provider の有無 × 同一/別オリジンの 4 通りで確認する。
  // ピッカーには中断用の AbortSignal が渡され、この時点では登録・再取得・ネイティブ呼び出しは起きない。
  it.each([
    [false, ''],
    [true, ''],
    [false, 'https://daemon.example'],
    [true, 'https://daemon.example'],
  ] as const)(
    'fills a host path on a headless daemon through the public entry (providers=%s, origin=%s)',
    async (providers, baseUrl) => {
      state.workspace.baseUrl = baseUrl;
      const onPickWorkspaceDirectory = vi.fn().mockResolvedValue('/host');
      await render({ onPickWorkspaceDirectory }, providers);
      await click('Open existing workspace');
      await click('Browse…');
      expect(pathInput().value).toBe('/host');
      expect(onPickWorkspaceDirectory.mock.calls[0][0].signal).toBeInstanceOf(
        AbortSignal,
      );
      expect(state.actions.addWorkspace).not.toHaveBeenCalled();
      expect(state.workspace.refreshCapabilities).not.toHaveBeenCalled();
      expect(state.actions.pickWorkspaceDirectory).not.toHaveBeenCalled();
    },
  );

  // 【補足】ネイティブピッカーが使える状況でも、ホストピッカーが渡されていればそちらを優先する。
  it('prefers the host picker when a same-origin native picker is available', async () => {
    state.workspace.capabilities.features.push('native_directory_picker');
    await render({ onPickWorkspaceDirectory: async () => '/host' });
    await click('Open existing workspace');
    await click('Browse…');
    expect(pathInput().value).toBe('/host');
    expect(state.actions.pickWorkspaceDirectory).not.toHaveBeenCalled();
  });

  // 【補足】ホストピッカーが「キャンセル（undefined）」「中断（AbortError）」「失敗（Error）」で終わっても
  // ネイティブピッカーに切り替えないことを確認する（ユーザーがキャンセルしたのに別ダイアログが開くのを防ぐ）。
  // Browse ボタンは再度押せる状態に戻り、エラー時のみ role="alert" のメッセージが表示される。
  it.each(['undefined', 'abort', 'error'])(
    'does not fall back to native after host %s',
    async (outcome) => {
      state.workspace.capabilities.features.push('native_directory_picker');
      await render({
        onPickWorkspaceDirectory: async () => {
          if (outcome === 'abort')
            throw new DOMException('Cancelled', 'AbortError');
          if (outcome === 'error') throw new Error('Host picker failed');
          return undefined;
        },
      });
      await click('Open existing workspace');
      await click('Browse…');
      expect(pathInput().value).toBe('');
      expect(state.actions.pickWorkspaceDirectory).not.toHaveBeenCalled();
      expect(state.actions.addWorkspace).not.toHaveBeenCalled();
      expect(button('Browse…')?.disabled).toBe(false);
      if (outcome === 'error')
        expect(document.querySelector('[role="alert"]')?.textContent).toContain(
          'Unable to open the folder picker',
        );
      else expect(document.querySelector('[role="alert"]')).toBeNull();
    },
  );

  // 【補足】ホストピッカーが無い場合は従来どおりネイティブピッカーを使う。
  it('keeps the native picker when no host picker is configured', async () => {
    state.workspace.capabilities.features.push('native_directory_picker');
    await render();
    await click('Open existing workspace');
    await click('Browse…');
    expect(pathInput().value).toBe('/native');
    expect(state.actions.pickWorkspaceDirectory).toHaveBeenCalledOnce();
    expect(state.actions.addWorkspace).not.toHaveBeenCalled();
  });

  // 【補足】ネイティブピッカーの応答待ちの間もダイアログはモーダル（背面操作不可）のままであることを確認する。
  // Radix の Dialog はモーダル中に body の pointer-events を 'none' にするので、それを指標にしている。
  // `let resolve!: ...` の `!` は「後で必ず代入される」と型チェッカーに伝える明確な代入アサーション。
  it('keeps the public native picker modal while selection is pending', async () => {
    let resolve!: (value: { selected: boolean; path: string }) => void;
    state.workspace.capabilities.features.push('native_directory_picker');
    state.actions.pickWorkspaceDirectory.mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    await render();
    await click('Open existing workspace');
    expect(document.body.style.pointerEvents).toBe('none');
    await click('Browse…');
    expect(document.body.style.pointerEvents).toBe('none');
    expect(
      document.querySelector('[data-slot="dialog-overlay"]'),
    ).not.toBeNull();
    await act(async () => resolve({ selected: true, path: '/native' }));
    expect(pathInput().value).toBe('/native');
    expect(document.body.style.pointerEvents).toBe('none');
    expect(state.actions.addWorkspace).not.toHaveBeenCalled();
  });

  // 【補足】ホストピッカーが無いとき、ネイティブピッカーを使えない 2 条件では Browse ボタン自体を出さない:
  // - headless: デーモンが 'native_directory_picker' を持たない
  // - cross-origin: デーモンが別オリジン（別マシンの可能性）にあり、そのマシンで OS ダイアログを開いても
  //   ブラウザ利用者には見えないため
  // パスの手入力欄は引き続き使える。
  it.each(['headless', 'cross-origin'])(
    'preserves the native %s gate without a host picker',
    async (gate) => {
      if (gate === 'cross-origin') {
        state.workspace.baseUrl = 'https://daemon.example';
        state.workspace.capabilities.features.push('native_directory_picker');
      }
      await render();
      await click('Open existing workspace');
      expect(pathInput()).not.toBeNull();
      expect(button('Browse…')).toBeUndefined();
      expect(state.actions.pickWorkspaceDirectory).not.toHaveBeenCalled();
    },
  );

  // 【補足】Browse ではパスを入れるだけで、送信ボタン（Add）を押したときに初めて
  // addWorkspace（デーモンへの登録）と refreshCapabilities（ワークスペース一覧の再取得）が 1 回ずつ走ることを確認する。
  // デーモンが 'persistent_workspace_registration' を持つ場合は persist: true で登録し、再起動後も残るようにする。
  // 登録後は新しいワークスペースが選択され、ダイアログは閉じる（入力欄が消える）。
  it.each([false, true])(
    'runs normal registration and refresh only after Add (persistence=%s)',
    async (persist) => {
      if (persist)
        state.workspace.capabilities.features.push(
          'persistent_workspace_registration',
        );
      const added = {
        id: 'host',
        cwd: '/host',
        primary: false,
        trusted: true,
        persisted: persist,
      };
      state.actions.addWorkspace.mockResolvedValue(added);
      state.workspace.refreshCapabilities.mockImplementation(async () => {
        state.workspace.capabilities = {
          ...state.workspace.capabilities,
          workspaces: [state.primary, added],
        };
        return state.workspace.capabilities;
      });
      await render({ onPickWorkspaceDirectory: async () => '/host' });
      await click('Open existing workspace');
      await click('Browse…');
      expect(state.actions.addWorkspace).not.toHaveBeenCalled();
      expect(state.workspace.refreshCapabilities).not.toHaveBeenCalled();
      const add = document.querySelector<HTMLButtonElement>(
        'button[type="submit"]',
      )!;
      await act(async () => add.click());
      expect(state.actions.addWorkspace).toHaveBeenCalledExactlyOnceWith(
        '/host',
        { persist },
      );
      expect(state.workspace.refreshCapabilities).toHaveBeenCalledOnce();
      expect(
        document.querySelector('[data-testid="selected-workspace"]')
          ?.textContent,
      ).toBe('/host');
      expect(pathInput()).toBeNull();
    },
  );

  // 【補足】登録はできても trusted: false（未信頼）のワークスペースは自動選択せず、
  // 選択中は '/project' のまま残ることを確認する（未信頼フォルダで勝手に作業を始めないため）。
  it('does not select an untrusted registered workspace', async () => {
    const added = {
      id: 'host',
      cwd: '/host',
      primary: false,
      trusted: false,
      persisted: false,
    };
    state.actions.addWorkspace.mockResolvedValue(added);
    state.workspace.refreshCapabilities.mockResolvedValue({
      ...state.workspace.capabilities,
      workspaces: [state.primary, added],
    });
    await render({ onPickWorkspaceDirectory: async () => '/host' });
    await click('Open existing workspace');
    await click('Browse…');
    const add = document.querySelector<HTMLButtonElement>(
      'button[type="submit"]',
    )!;
    await act(async () => add.click());
    expect(state.actions.addWorkspace).toHaveBeenCalledExactlyOnceWith(
      '/host',
      { persist: false },
    );
    expect(state.workspace.refreshCapabilities).toHaveBeenCalledOnce();
    expect(
      document.querySelector('[data-testid="selected-workspace"]')?.textContent,
    ).toBe('/project');
  });

  // 【補足】ホストピッカーの応答待ち中に接続が変わった（クライアントの差し替え / 状態が error / 接続先オリジン変更）場合:
  // 1. 渡していた AbortSignal が中断（aborted）される
  // 2. その後に古い結果 '/stale' が届いても入力欄に反映せず、エラー表示も出さない
  // 3. status 変化の場合は切断中 Browse を隠し、再接続後は新しいピッカーで正常に選択できる
  // 別の接続先向けに選んだパスを誤って使わないための検証。
  it.each(['client', 'status', 'origin'])(
    'aborts an old host invocation when the connection %s changes',
    async (change) => {
      let signal: AbortSignal | undefined;
      let resolve!: (value: string) => void;
      const onPickWorkspaceDirectory: WebShellWorkspaceDirectoryPicker = (
        opts,
      ) => {
        signal = opts?.signal;
        return new Promise<string>((done) => {
          resolve = done;
        });
      };
      await render({ onPickWorkspaceDirectory });
      await click('Open existing workspace');
      await click('Browse…');
      expect(signal?.aborted).toBe(false);
      if (change === 'client')
        state.workspace.client = { ...state.workspace.client };
      if (change === 'status') state.workspace.status = 'error';
      if (change === 'origin')
        state.workspace.baseUrl = 'https://another.example';
      await render({ onPickWorkspaceDirectory });
      expect(signal?.aborted).toBe(true);
      await act(async () => resolve('/stale'));
      expect(pathInput()).not.toBeNull();
      expect(pathInput().value).not.toBe('/stale');
      expect(document.querySelector('[role="alert"]')).toBeNull();
      expect(state.actions.addWorkspace).not.toHaveBeenCalled();
      if (change === 'status') {
        expect(button('Browse…')).toBeUndefined();
        state.workspace.status = 'connected';
        await render({ onPickWorkspaceDirectory: async () => '/recovered' });
        await click('Browse…');
        expect(pathInput().value).toBe('/recovered');
        expect(state.actions.addWorkspace).not.toHaveBeenCalled();
      }
    },
  );

  // 【補足】ホスト側が再レンダーのたびに onPickWorkspaceDirectory をインライン関数として作り直しても
  // （関数の参照は変わるが中身は同じ）、待機中の選択を中断しないことを確認する。
  // React では props の関数参照が毎回変わるのはよくあるため、参照変化だけで abort すると選択が使えなくなる。
  it('does not cancel a pending selection when the host recreates an inline callback', async () => {
    let signal: AbortSignal | undefined;
    let resolve!: (value: string) => void;
    const pending = new Promise<string>((done) => {
      resolve = done;
    });
    await render({
      onPickWorkspaceDirectory: (opts) => {
        signal = opts?.signal;
        return pending;
      },
    });
    await click('Open existing workspace');
    await click('Browse…');
    await render({ onPickWorkspaceDirectory: () => pending });
    expect(signal?.aborted).toBe(false);
    await act(async () => resolve('/host'));
    expect(pathInput().value).toBe('/host');
    expect(state.actions.addWorkspace).not.toHaveBeenCalled();
  });

  // 【補足】standalone モードで、ダイアログの「場所（location）」選択から別のコンピューター
  // （localStorage の 'qwen-remote-connections' に保存されたリモート接続）を選んだ場合、
  // 現在の接続先向けのホストピッカーは使えないので Browse を隠すことを確認する。
  it('withholds the connected host picker after selecting another computer', async () => {
    window.localStorage.setItem(
      'qwen-remote-connections',
      JSON.stringify(['https://another.example']),
    );
    const onPickWorkspaceDirectory = vi
      .fn()
      .mockResolvedValue('/connected-host');
    await render({ onPickWorkspaceDirectory }, false, true);
    await click('Open existing workspace');
    expect(button('Browse…')).toBeDefined();
    const location = document.querySelector<HTMLButtonElement>(
      'button[aria-labelledby="workspace-location-label"]',
    )!;
    expect(location).not.toBeNull();
    await act(async () => location.click());
    const other = [
      ...document.querySelectorAll<HTMLElement>('[role="option"]'),
    ].find((option) => option.textContent === 'another.example')!;
    expect(other).toBeDefined();
    await act(async () => other.click());
    expect(pathInput()).not.toBeNull();
    expect(button('Browse…')).toBeUndefined();
    expect(onPickWorkspaceDirectory).not.toHaveBeenCalled();
    expect(state.actions.pickWorkspaceDirectory).not.toHaveBeenCalled();
  });

  // 【補足】ホストピッカーの応答待ち中に、ホストが onPickWorkspaceDirectory を取り除いた場合:
  // 1. 実行中のホストピッカーを abort し、Browse を押せる状態に戻す
  // 2. 次の Browse はネイティブピッカーを使い '/native' が入る
  // 3. その後に古いホストピッカーの成功（resolve）や失敗（reject）が遅れて届いても無視する
  it.each(['resolve', 'reject'])(
    'cancels a removed host picker before returning to native and ignores late %s',
    async (outcome) => {
      state.workspace.capabilities.features.push('native_directory_picker');
      let signal: AbortSignal | undefined;
      let resolve!: (value: string) => void;
      let reject!: (error: Error) => void;
      const onPickWorkspaceDirectory: WebShellWorkspaceDirectoryPicker = (
        opts,
      ) => {
        signal = opts?.signal;
        return new Promise<string>((done, fail) => {
          resolve = done;
          reject = fail;
        });
      };
      await render({ onPickWorkspaceDirectory });
      await click('Open existing workspace');
      await click('Browse…');
      expect(signal?.aborted).toBe(false);
      await render();
      expect(signal?.aborted).toBe(true);
      expect(button('Browse…')?.disabled).toBe(false);
      await click('Browse…');
      expect(state.actions.pickWorkspaceDirectory).toHaveBeenCalledOnce();
      expect(pathInput().value).toBe('/native');
      await act(async () => {
        if (outcome === 'resolve') resolve('/old-host');
        else reject(new Error('Late host failure'));
      });
      expect(pathInput().value).toBe('/native');
      expect(document.querySelector('[role="alert"]')).toBeNull();
      expect(state.actions.addWorkspace).not.toHaveBeenCalled();
    },
  );
});
