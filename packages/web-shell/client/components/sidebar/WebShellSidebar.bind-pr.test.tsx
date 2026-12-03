// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { STANDALONE_SESSIONS_CAPABILITY } from '@qwen-code/sdk/daemon';
import {
  clickSidebarElement as click,
  createSidebarMocks,
  DAEMON_APPROVAL_MODES,
  flushSidebar,
  installSidebarDomShims,
  makeSidebarSession as makeSession,
  useResolvedWebShellSessions,
  sidebarSessionPage,
  useSidebarSessionCatalogQuery,
} from '../../test/sidebarHarness';

// 【補足】このファイルの役割: Web Shell のサイドバー本体 WebShellSidebar（./WebShellSidebar.tsx）のうち、
// セッション行の「…（More actions）」メニューにある PR 関連機能の結合テスト。
//   1. 「Bind PR」: セッションに GitHub の Pull Request（PR）を紐付ける。現在のセッションなら
//      useActions().bindSessionPr、他のセッションならワークスペース単位（workspace-scoped）の
//      クライアントの updateSessionMetadata という、別々の経路（ルート）でデーモンへ書き込む。
//   2. 表示条件: capabilities（デーモンが対応する機能フラグ）や、ホストが許可したメニュー項目
//      （sessionActions.items）、スタンドアロンかどうかでメニュー項目の有無が変わる。
//   3. Autofix PR: PR を自動修正・監視（watch）する /autofix-pr スキルの起動・再開・監視状態の表示。
// 共通のモック・ヘルパーは test/sidebarHarness.ts にある。

// 【補足】サイドバー共通モックを生成。connection.capabilities は beforeEach で毎回上書きする。
const mocks = createSidebarMocks({
  connection: { capabilities: undefined },
});
const {
  connection,
  workspace,
  active,
  pinned,
  archived,
  refreshSessionCatalogQueries,
  useSessionCatalogQueries,
  loadSession,
} = mocks;

// 【補足】デーモン接続用の React フック群（daemon-react-sdk）をハーネスのモックに差し替える。
// useSessions は options（archiveState / group）に応じて active / pinned / archived のページを返す。
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  DAEMON_APPROVAL_MODES,
  useConnection: () => mocks.connection,
  useActions: () => mocks.actions,
  useWorkspace: () => mocks.workspace,
  useWorkspaceActions: () => mocks.workspaceActions,
  useChannels: () => mocks.channels,
  useStreamingState: () => 'idle',
  useSessions: (options?: { archiveState?: string; group?: string }) =>
    sidebarSessionPage(mocks, options),
}));

// 【補足】vi.hoisted は vi.mock のファクトリより先に評価される値を作る仕組み。
// vi.mock はファイル先頭へ巻き上げられるため、通常の const をファクトリ内で参照すると未初期化になる。
// refreshWorkspace は PR 紐付け成功後に「そのワークスペースの一覧を再取得したか」を検証するために使う。
const { refreshWorkspace } = vi.hoisted(() => ({
  refreshWorkspace: vi.fn(),
}));

// 【補足】セッションカタログ（セッション一覧のキャッシュ層）のフックを差し替える。
// ポーリングは無効化（undefined を返す）し、クエリ結果はハーネスの状態から合成する。
vi.mock('../../session-catalog/session-catalog-hooks', () => ({
  useWebShellSessions: (options?: {
    enabled?: boolean;
    archiveState?: string;
    group?: string;
  }) => useResolvedWebShellSessions(mocks, options),
  useSessionCatalogController: () => ({
    refreshQueries: refreshSessionCatalogQueries,
    invalidateWorkspace: vi.fn(),
    refreshWorkspace,
    renamed: vi.fn(),
    toggleSessionPinned: vi.fn(),
  }),
  useSessionCatalogPolling: () => undefined,
  useSessionCatalogQuery: (
    client: typeof mocks.workspace.client,
    query: { workspaceCwd: string; options?: Record<string, unknown> },
    options: { autoLoad?: boolean; enabled?: boolean },
  ) => useSidebarSessionCatalogQuery(client, query, options),
  useSessionCatalogQueries,
}));

import type { AutofixPrContextValue } from '../autofixPr/AutofixPrContext';

// 【補足】トップレベル await による動的 import（ESM ならではの書き方）。モック登録後に確実に
// 対象モジュールを読み込むため、静的 import ではなく await import(...) を使っている。
const { I18nProvider } = await import('../../i18n');
const { indexAutofixPrWatches } = await import('../../utils/autofixPrWatches');
const { AutofixPrContext } = await import('../autofixPr/AutofixPrContext');
const { WebShellSidebar } = await import('./WebShellSidebar');

// 【補足】jsdom に無い PointerEvent / setPointerCapture 等を補う（Radix のメニューが pointerdown で開くため）。
installSidebarDomShims();

// 【補足】既定の capabilities。workspace_session_metadata（セッションのメタデータ更新 API）と
// workspace_qualified_rest_core（ワークスペースを指定した REST API）に対応したデーモンを想定する。
const metadataCapabilities = {
  qwenCodeVersion: '1.2.3',
  features: ['workspace_session_metadata', 'workspace_qualified_rest_core'],
};

let root: Root;
let container: HTMLDivElement;

// 【補足】WebShellSidebar を英語の I18nProvider 付きで描画するヘルパー。必須のコールバックは空関数で埋める。
// - standalone=true: スタンドアロンセッション用コールバックを渡し、「No workspace」セクションを有効化
// - autofixCtx: Autofix PR の監視状態を AutofixPrContext.Provider で注入（React の Context は
//   Java でいえばスレッドローカル的に下位コンポーネントへ値を配る仕組み）
function renderSidebar(
  props: {
    sessionActions?: React.ComponentProps<
      typeof WebShellSidebar
    >['sessionActions'];
    standalone?: boolean;
    collapsed?: boolean;
    onOpenPrWatches?: () => void;
    autofixCtx?: AutofixPrContextValue;
  } = {},
): void {
  const sidebar = (
    <WebShellSidebar
      collapsed={props.collapsed ?? false}
      onCollapsedChange={() => {}}
      onOpenSettings={() => {}}
      onOpenDaemonStatus={() => {}}
      onOpenScheduledTasks={() => {}}
      onOpenPrWatches={props.onOpenPrWatches}
      onOpenGoals={() => {}}
      onOpenSessions={() => {}}
      onOpenSplitView={() => {}}
      onNewSession={() => false}
      onLoadSession={loadSession}
      onError={() => {}}
      sessionActions={props.sessionActions}
      onLoadStandaloneSession={props.standalone ? async () => {} : undefined}
      onStandaloneNotice={props.standalone ? () => {} : undefined}
    />
  );
  act(() => {
    root.render(
      <I18nProvider language="en">
        {props.autofixCtx ? (
          <AutofixPrContext.Provider value={props.autofixCtx}>
            {sidebar}
          </AutofixPrContext.Provider>
        ) : (
          sidebar
        )}
      </I18nProvider>,
    );
  });
}

// 【補足】各テスト前: 描画先を作り、接続先を「/tmp/project ワークスペース・セッション未接続」に戻し、
// セッション一覧を空にして、各モックの呼び出し履歴と戻り値をリセットする。
beforeEach(() => {
  window.localStorage.clear();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  connection.sessionId = null;
  connection.workspaceCwd = '/tmp/project';
  connection.capabilities = metadataCapabilities;
  workspace.capabilities = metadataCapabilities;
  active.sessions = [];
  active.data = active.sessions;
  pinned.sessions = [];
  pinned.data = pinned.sessions;
  archived.sessions = [];
  archived.data = archived.sessions;
  refreshSessionCatalogQueries.mockReset();
  useSessionCatalogQueries.mockReset();
  useSessionCatalogQueries.mockReturnValue([]);
  loadSession.mockReset();
  mocks.actions.bindSessionPr.mockClear();
  mocks.actions.bindSessionPr.mockResolvedValue({ prs: [] });
  workspace.client.updateSessionMetadata.mockClear();
  workspace.client.workspaceByCwd.mockClear();
  refreshWorkspace.mockClear();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  window.localStorage.clear();
});

// 【補足】セッション行の「More actions」ボタンに pointerdown を送ってメニューを開き、role="menu" 要素を返す。
// Radix の DropdownMenu は click ではなく pointerdown で開くため、このイベントを直接投げている。
async function openSessionMenu(): Promise<HTMLElement> {
  const trigger = container.querySelector<HTMLButtonElement>(
    'button[aria-label="More actions"]',
  );
  expect(trigger).not.toBeNull();
  act(() => {
    trigger!.dispatchEvent(
      new PointerEvent('pointerdown', { bubbles: true, button: 0 }),
    );
  });
  await flushSidebar();
  const menu = document.querySelector<HTMLElement>('[role="menu"]');
  expect(menu).not.toBeNull();
  return menu!;
}

// 【補足】メニュー内から表示テキストが一致する項目を探す（無ければ undefined）。
function menuItem(menu: HTMLElement, label: string): HTMLElement | undefined {
  return Array.from(
    menu.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ).find((item) => item.textContent?.trim() === label);
}

function bindPrInput(): HTMLInputElement {
  return document.querySelector<HTMLInputElement>(
    'input[aria-label="Bind PR"]',
  )!;
}

// 【補足】Bind PR ダイアログの入力欄に値を入れてフォーム送信する。
// React の制御入力は value の直接代入では onChange が発火しないため、プロトタイプの value セッターを
// 呼んでから input イベントを投げる（React テストでよく使う手法）。
async function typeAndSubmit(value: string): Promise<void> {
  const input = bindPrInput();
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!;
    setter.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => {
    input.form!.dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true }),
    );
  });
  await flushSidebar();
}

const PR_URL = 'https://github.com/QwenLM/qwen-code/pull/16865';

describe('WebShellSidebar bind PR', () => {
  // 【補足】現在接続中のセッション（s1）なら、メニューから Bind PR を開いて PR URL を送信すると
  // URL から PR 番号（16865）を取り出して actions.bindSessionPr に渡し、成功後にワークスペース一覧を
  // 再取得（refreshWorkspace）してダイアログを閉じることを検証する。
  it('shows Bind PR in the session menu and binds the current session through session actions', async () => {
    connection.sessionId = 's1';
    active.sessions = [makeSession('s1')];
    active.data = active.sessions;
    renderSidebar();
    await flushSidebar();

    const menu = await openSessionMenu();
    const item = menuItem(menu, 'Bind PR');
    expect(item).not.toBeUndefined();
    act(() => click(item!));
    await flushSidebar();

    expect(bindPrInput()).not.toBeNull();
    await typeAndSubmit(PR_URL);
    expect(mocks.actions.bindSessionPr).toHaveBeenCalledWith({
      number: 16865,
      url: PR_URL,
    });
    expect(refreshWorkspace).toHaveBeenCalledWith('/tmp/project');
    expect(document.querySelector('input[aria-label="Bind PR"]')).toBeNull();
  });

  // 【補足】現在のセッション以外（接続中は 'current'、対象は 's1'）に紐付ける場合は、
  // workspaceByCwd('/tmp/project') で得たワークスペース単位のクライアント経由で
  // updateSessionMetadata('s1', { pr }) を呼ぶことを検証する。現在セッション用の経路や
  // ワークスペース非指定のグローバル経路を使うと、別ワークスペースのセッションに誤って書く恐れがある。
  it('binds another session through the workspace metadata route, not the global or current-session route', async () => {
    connection.sessionId = 'current';
    active.sessions = [makeSession('s1')];
    active.data = active.sessions;
    renderSidebar();
    await flushSidebar();

    const menu = await openSessionMenu();
    act(() => click(menuItem(menu, 'Bind PR')!));
    await flushSidebar();
    await typeAndSubmit(PR_URL);

    // The bind must go through the session's workspace-scoped client: not
    // the current-session action and not the global (unscoped) route.
    //
    // 日本語
    // 紐付けはそのセッションのワークスペース単位クライアントを通さなければならない。
    // 現在セッション用のアクションでも、グローバル（ワークスペース非指定）のルートでもない。
    // 【補足】mock.results.at(-1).value は「最後の workspaceByCwd 呼び出しが返したオブジェクト」。
    expect(workspace.client.workspaceByCwd).toHaveBeenCalledWith(
      '/tmp/project',
    );
    const scoped = workspace.client.workspaceByCwd.mock.results.at(-1)!.value;
    expect(scoped.updateSessionMetadata).toHaveBeenCalledWith('s1', {
      pr: { number: 16865, url: PR_URL },
    });
    expect(mocks.actions.bindSessionPr).not.toHaveBeenCalled();
    expect(workspace.client.updateSessionMetadata).not.toHaveBeenCalled();
    expect(refreshWorkspace).toHaveBeenCalledWith('/tmp/project');
  });

  // 【補足】ホスト（Web Shell を埋め込むアプリ）が sessionActions.items で 'bindPr' を許可し 'rename' を
  // 許可しない場合でも、Bind PR は独立して表示されることを検証する（rename に便乗した判定ではない）。
  it('shows Bind PR when the host enables it without rename', async () => {
    connection.sessionId = 's1';
    active.sessions = [makeSession('s1')];
    active.data = active.sessions;
    renderSidebar({ sessionActions: { items: ['bindPr', 'delete', 'pin'] } });
    await flushSidebar();

    const menu = await openSessionMenu();
    expect(menuItem(menu, 'Bind PR')).not.toBeUndefined();
    expect(menuItem(menu, 'Rename')).toBeUndefined();
  });

  // 【補足】紐付けが失敗したらダイアログを開いたまま role="alert" でエラーを表示し、
  // 送信中フラグが解除されて「cancel」で閉じられることを検証する。
  it('keeps the dialog open with an error when the bind fails', async () => {
    connection.sessionId = 's1';
    active.sessions = [makeSession('s1')];
    active.data = active.sessions;
    mocks.actions.bindSessionPr.mockRejectedValueOnce(new Error('locked'));
    renderSidebar();
    await flushSidebar();

    const menu = await openSessionMenu();
    act(() => click(menuItem(menu, 'Bind PR')!));
    await flushSidebar();
    await typeAndSubmit(PR_URL);

    expect(
      document.querySelector('input[aria-label="Bind PR"]'),
    ).not.toBeNull();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      'Bind PR failed',
    );
    // The submitting flag must reset so the dialog can still be dismissed.
    // （訳: 送信中フラグがリセットされ、ダイアログを閉じられる状態でなければならない。）
    const cancel = Array.from(
      document.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent?.trim() === 'cancel');
    expect(cancel).not.toBeUndefined();
    act(() => click(cancel!));
    await flushSidebar();
    expect(document.querySelector('input[aria-label="Bind PR"]')).toBeNull();
  });

  // 【補足】ホストが許可した items に 'bindPr' が無ければ、Bind PR を表示しないことを検証する。
  it('hides Bind PR when the host items exclude it', async () => {
    connection.sessionId = 's1';
    active.sessions = [makeSession('s1')];
    active.data = active.sessions;
    renderSidebar({ sessionActions: { items: ['rename', 'delete', 'pin'] } });
    await flushSidebar();

    const menu = await openSessionMenu();
    expect(menuItem(menu, 'Rename')).not.toBeUndefined();
    expect(menuItem(menu, 'Bind PR')).toBeUndefined();
  });

  // 【補足】現在のセッションでない行で、デーモンがメタデータ更新機能を持たない（features: []）場合、
  // メタデータを書き換えられないので Bind PR を出さない（Delete は出る）ことを検証する。
  it('hides Bind PR when the session cannot be renamed', async () => {
    connection.sessionId = 'current';
    connection.capabilities = { qwenCodeVersion: '1.2.3', features: [] };
    workspace.capabilities = { qwenCodeVersion: '1.2.3', features: [] };
    active.sessions = [makeSession('s1')];
    active.data = active.sessions;
    renderSidebar();
    await flushSidebar();

    // Open the menu so the assertion reads rendered items, not the empty
    // DOM Radix leaves behind while the menu is closed.
    //
    // 日本語
    // メニューを開いてから検証する。閉じている間に Radix が残す空の DOM ではなく、
    // 実際に描画された項目を読むため（閉じたままだと「無い」ことが常に成り立ってしまう）。
    const menu = await openSessionMenu();
    expect(menuItem(menu, 'Delete')).not.toBeUndefined();
    expect(menuItem(menu, 'Bind PR')).toBeUndefined();
  });

  it('shows Bind PR for the current session in a mutable scope even without capabilities', async () => {
    // The first arm of canMutateSessionMetadata (isCurrentSession &&
    // isMutableSessionScope) short-circuits before any capability check, so the
    // attached session in the primary workspace shows Bind PR with no
    // capabilities at all — the contrast to the non-current row above. Adding
    // a capability requirement to that arm reds this test.
    //
    // 日本語
    // canMutateSessionMetadata の最初の分岐（isCurrentSession && isMutableSessionScope）は
    // capability の確認より前に true を返して打ち切る（short-circuit）。そのため、プライマリ
    // ワークスペースで接続中のセッションは capability が一切なくても Bind PR を表示する。
    // これは上の「現在のセッションでない行」との対比になっている。この分岐に capability の
    // 条件を追加すると、このテストが失敗（red）する。
    connection.sessionId = 's1';
    connection.capabilities = { qwenCodeVersion: '1.2.3', features: [] };
    workspace.capabilities = { qwenCodeVersion: '1.2.3', features: [] };
    active.sessions = [makeSession('s1')];
    active.data = active.sessions;
    renderSidebar();
    await flushSidebar();

    const menu = await openSessionMenu();
    expect(menuItem(menu, 'Bind PR')).not.toBeUndefined();
  });

  // 【補足】書き込み中（Promise 未解決）にキャンセルして再度開いたとき、前回の「送信中」状態が
  // 残って入力欄が disabled のまま（＝操作不能なフォーム）にならないことを検証する。
  // さらに、放棄した書き込みが後から成功しても、再オープンしたダイアログに影響しないことも確認する。
  it('reopening Bind PR after cancelling a pending write is not a dead form', async () => {
    connection.sessionId = 's1';
    active.sessions = [makeSession('s1')];
    active.data = active.sessions;
    let resolveBind!: (value: { prs: never[] }) => void;
    mocks.actions.bindSessionPr.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveBind = resolve;
        }),
    );
    renderSidebar();
    await flushSidebar();

    let menu = await openSessionMenu();
    act(() => click(menuItem(menu, 'Bind PR')!));
    await flushSidebar();
    await typeAndSubmit(PR_URL);
    // Cancel while the write is still in flight.
    // （訳: 書き込みがまだ通信中のうちにキャンセルする。）
    const cancel = Array.from(
      document.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent?.trim() === 'cancel');
    act(() => click(cancel!));
    await flushSidebar();
    expect(document.querySelector('input[aria-label="Bind PR"]')).toBeNull();

    // Reopen: the submitting flag must not outlive the dismissed dialog.
    // （訳: 再度開く。送信中フラグが、閉じたダイアログより長生きしてはならない。）
    menu = await openSessionMenu();
    const reopenItem = menuItem(menu, 'Bind PR');
    expect(reopenItem).not.toBeUndefined();
    act(() => click(reopenItem!));
    await flushSidebar();
    expect(bindPrInput()).not.toBeNull();
    expect(bindPrInput().disabled).toBe(false);
    // The abandoned write settling must not touch the reopened dialog.
    // （訳: 放棄された書き込みが完了しても、再オープンしたダイアログに触れてはならない。）
    await act(async () => {
      resolveBind({ prs: [] });
    });
    await flushSidebar();
    expect(bindPrInput().disabled).toBe(false);
  });

  // 【補足】上のテストの失敗版。放棄した書き込みが後から失敗（reject）しても、再オープンした
  // ダイアログにエラーを表示せず、入力も有効なままであることを検証する。
  // 実装側は書き込みごとのトークン（世代番号）を持ち、古いトークンの結果を無視する設計。
  it('a late failure from an abandoned write does not error a reopened form', async () => {
    connection.sessionId = 's1';
    active.sessions = [makeSession('s1')];
    active.data = active.sessions;
    let rejectBind!: (err: Error) => void;
    mocks.actions.bindSessionPr.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          rejectBind = reject;
        }),
    );
    renderSidebar();
    await flushSidebar();

    let menu = await openSessionMenu();
    act(() => click(menuItem(menu, 'Bind PR')!));
    await flushSidebar();
    await typeAndSubmit(PR_URL);
    // Cancel while the write is in flight, then reopen.
    // （訳: 書き込み中にキャンセルし、それから再度開く。）
    const cancel = Array.from(
      document.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent?.trim() === 'cancel');
    act(() => click(cancel!));
    await flushSidebar();
    menu = await openSessionMenu();
    act(() => click(menuItem(menu, 'Bind PR')!));
    await flushSidebar();
    expect(bindPrInput().disabled).toBe(false);
    // The abandoned write now fails; the catch token guard must keep the
    // error off the reopened dialog (no alert, form still usable).
    //
    // 日本語
    // ここで放棄した書き込みが失敗する。catch 内のトークンガードにより、そのエラーを
    // 再オープンしたダイアログに出してはならない（アラートなし、フォームは引き続き使える）。
    await act(async () => {
      rejectBind(new Error('late failure'));
    });
    await flushSidebar();
    expect(document.querySelector('[role="alert"]')).toBeNull();
    expect(bindPrInput().disabled).toBe(false);
  });

  // 【補足】作業ディレクトリ（workspaceCwd）を持たないセッションは、ワークスペース単位クライアントを
  // 作れないので、トップレベルの workspace.client.updateSessionMetadata で紐付けることを検証する。
  it('binds a cwd-less session through the top-level client', async () => {
    connection.sessionId = 'current';
    connection.workspaceCwd = '';
    connection.capabilities = {
      qwenCodeVersion: '1.2.3',
      features: ['workspace_session_metadata'],
    };
    workspace.capabilities = connection.capabilities;
    active.sessions = [makeSession('s1', { workspaceCwd: '' })];
    active.data = active.sessions;
    renderSidebar();
    await flushSidebar();

    const menu = await openSessionMenu();
    act(() => click(menuItem(menu, 'Bind PR')!));
    await flushSidebar();
    await typeAndSubmit(PR_URL);
    expect(workspace.client.updateSessionMetadata).toHaveBeenCalledWith('s1', {
      pr: { number: 16865, url: PR_URL },
    });
    expect(mocks.actions.bindSessionPr).not.toHaveBeenCalled();
  });

  // 【補足】デーモンが複数ワークスペース（primary の /tmp/project と secondary の /tmp/other-ws）を
  // 扱う場合、2 つ目のワークスペースのセッションへの紐付けは、接続中ワークスペースではなく
  // そのセッションのワークスペース（/tmp/other-ws）用クライアントを通すことを検証する。
  it('routes a second-workspace bind through that workspace, not the connection’s', async () => {
    connection.sessionId = 'current';
    connection.workspaceCwd = '/tmp/project';
    const caps = {
      qwenCodeVersion: '1.2.3',
      features: ['workspace_session_metadata', 'workspace_qualified_rest_core'],
      workspaces: [
        { id: 'w0', cwd: '/tmp/project', primary: true, trusted: true },
        { id: 'w1', cwd: '/tmp/other-ws', primary: false, trusted: true },
      ],
    };
    connection.capabilities = caps;
    workspace.capabilities = caps;
    active.sessions = [makeSession('s1', { workspaceCwd: '/tmp/other-ws' })];
    active.data = active.sessions;
    renderSidebar();
    await flushSidebar();

    const menu = await openSessionMenu();
    act(() => click(menuItem(menu, 'Bind PR')!));
    await flushSidebar();
    await typeAndSubmit(PR_URL);
    expect(workspace.client.workspaceByCwd).toHaveBeenCalledWith(
      '/tmp/other-ws',
    );
    const scoped = workspace.client.workspaceByCwd.mock.results.at(-1)!.value;
    expect(scoped.updateSessionMetadata).toHaveBeenCalledWith('s1', {
      pr: { number: 16865, url: PR_URL },
    });
    expect(workspace.client.updateSessionMetadata).not.toHaveBeenCalled();
    expect(mocks.actions.bindSessionPr).not.toHaveBeenCalled();
  });

  it('hides Bind PR on a secondary-workspace session lacking workspace_qualified_rest_core', async () => {
    // The second capability gate the sidebar-customization doc names: a
    // locked/restricted secondary workspace needs workspace_qualified_rest_core
    // on top of workspace_session_metadata. With only the metadata capability
    // canMutateSessionMetadata falls through to canUseWorkspaceQualifiedActions,
    // which is false here, so Bind PR must not be offered. Verified
    // load-bearing: dropping the qualified-rest requirement from that
    // predicate makes the row render a menu WITH Bind PR, reddening this test.
    //
    // 日本語
    // サイドバーのカスタマイズ文書に記載された 2 つ目の capability ゲート: ロック/制限された
    // セカンダリワークスペースでは、workspace_session_metadata に加えて
    // workspace_qualified_rest_core が必要。メタデータ capability だけの場合、
    // canMutateSessionMetadata は canUseWorkspaceQualifiedActions の判定に進み、ここではそれが
    // false なので Bind PR を出してはならない。この条件が実際に効いていることは確認済みで、
    // 判定式から qualified-rest の要件を外すと行のメニューに Bind PR が出てテストが失敗する。
    connection.sessionId = 'current';
    connection.workspaceCwd = '/tmp/project';
    const caps = {
      qwenCodeVersion: '1.2.3',
      features: ['workspace_session_metadata'],
      workspaces: [
        { id: 'w0', cwd: '/tmp/project', primary: true, trusted: true },
        { id: 'w1', cwd: '/tmp/other-ws', primary: false, trusted: true },
      ],
    };
    connection.capabilities = caps;
    workspace.capabilities = caps;
    active.sessions = [makeSession('s1', { workspaceCwd: '/tmp/other-ws' })];
    active.data = active.sessions;
    renderSidebar();
    await flushSidebar();

    // Without the qualified-rest capability the secondary workspace's whole
    // action menu collapses, so there may be no trigger; open it only if the
    // row offers one. Either way Bind PR must not appear among the items.
    //
    // 日本語
    // qualified-rest の capability がないと、セカンダリワークスペースの操作メニュー全体が出なくなるので、
    // トリガーボタン自体が無いことがある。行にトリガーがある場合だけ開く。どちらの場合でも
    // Bind PR が項目に現れてはならない。
    const trigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="More actions"]',
    );
    if (trigger) {
      act(() => {
        trigger.dispatchEvent(
          new PointerEvent('pointerdown', { bubbles: true, button: 0 }),
        );
      });
      await flushSidebar();
    }
    const menu = document.querySelector<HTMLElement>('[role="menu"]');
    expect(menu ? menuItem(menu, 'Bind PR') : undefined).toBeUndefined();
  });

  // 【補足】スタンドアロンセッションの行では、メタデータ更新が可能でも Bind PR を出さないことを検証する。
  it('hides Bind PR on a standalone row even with metadata mutation enabled', async () => {
    connection.sessionId = null;
    // Register the standalone cwd as a trusted workspace and advertise the
    // metadata + qualified-rest capabilities so canMutateSessionMetadata is
    // TRUE for the row. Then the only thing hiding Bind PR is the standalone
    // conjunct — deleting !standalone would offer Bind PR here (a route that
    // only accepts displayName). Verified load-bearing: removing !standalone
    // reds this test.
    //
    // 日本語
    // スタンドアロンの cwd を信頼済みワークスペースとして登録し、metadata と qualified-rest の
    // capability も公開して、この行に対する canMutateSessionMetadata を TRUE にする。そうすると
    // Bind PR を隠しているのは「スタンドアロンではない（!standalone）」という条件だけになる。
    // !standalone を消すとここで Bind PR が出てしまう（スタンドアロンの更新ルートは displayName しか
    // 受け付けないので、PR を送っても機能しない）。!standalone を外すとこのテストが失敗することを確認済み。
    const caps = {
      qwenCodeVersion: '1.2.3',
      features: [
        STANDALONE_SESSIONS_CAPABILITY,
        'workspace_session_metadata',
        'workspace_qualified_rest_core',
      ],
      workspaces: [
        {
          id: 'ws-solo',
          cwd: '/private/standalone/solo1',
          primary: false,
          trusted: true,
        },
      ],
    };
    connection.capabilities = caps;
    workspace.capabilities = caps;
    workspace.client.listStandaloneSessionsPage.mockResolvedValue({
      sessions: [
        {
          sessionId: 'solo1',
          displayName: 'Solo',
          workspaceCwd: '/private/standalone/solo1',
          sourceType: 'standalone',
          context: { kind: 'standalone' },
          createdAt: '2026-11-11T00:00:00.000Z',
          updatedAt: '2026-11-11T00:00:00.000Z',
        },
      ],
    });
    renderSidebar({ standalone: true });
    await flushSidebar();

    const menu = await openSessionMenu();
    // The menu renders and Rename is available (metadata mutation is on), so
    // the absence of Bind PR is attributable to the standalone exclusion.
    //
    // 日本語
    // メニューは描画され Rename も使える（メタデータ更新は有効）ので、Bind PR が無いのは
    // スタンドアロン除外の条件によるものだと特定できる。
    expect(menuItem(menu, 'Rename')).not.toBeUndefined();
    expect(menuItem(menu, 'Bind PR')).toBeUndefined();
  });

  // 【補足】セッションに紐付いた PR ごとに、監視（watch）状態に応じた Autofix 項目を出すことを検証する。
  // 準備するデータ:
  //   - lists: ワークスペース（キー '' = プライマリ）ごとの監視一覧。#102 は最近チェック済み（監視中）、
  //     #103 は未チェックで休止中。indexAutofixPrWatches が PR URL をキーに索引（watchIndex）を作る。
  //   - セッション s1 の PR: #100 merged / #101〜#103 open
  // 期待される挙動:
  //   1. マージ済み #100 は項目なし
  //   2. 監視なしの #101 → 「Autofix PR #101」→ 新セッションで `/autofix-pr <URL>` を開始
  //   3. 監視中の #102 → 「PR #102 watch (Watching)」→ openWatch で監視詳細を開く
  //   4. 休止中の #103 → 「Resume autofix PR #103」→ `/autofix-pr resume 103` で再開
  it('offers state-aware autofix-pr items in the session overflow menu for open PRs only', async () => {
    const startInNewSession = vi.fn().mockResolvedValue(undefined);
    const openWatch = vi.fn().mockResolvedValue(undefined);
    const lists = new Map([
      [
        '',
        {
          available: true,
          watches: [
            {
              pr: 102,
              repo: 'o/r',
              host: 'github.com',
              url: 'https://github.com/o/r/pull/102',
              headRefName: 'feat/watched',
              headSha: 'a'.repeat(40),
              pushes: 0,
              maxPushes: 10,
              session: 'watch-sess',
              preparedAt: null,
              lastCheck: null,
              checkedRecently: true,
              lastRound: null,
              stopped: null,
              watch: {
                every: 2,
                reply: true,
                instructions: '',
                task: 'feedc0ffee12',
              },
              ended: null,
              needsHuman: [],
              worktreeExists: true,
              fix: null,
            },
            {
              pr: 103,
              repo: 'o/r',
              host: 'github.com',
              url: 'https://github.com/o/r/pull/103',
              headRefName: 'feat/idle',
              headSha: 'a'.repeat(40),
              pushes: 1,
              maxPushes: 10,
              session: 'idle-sess',
              preparedAt: null,
              lastCheck: null,
              checkedRecently: false,
              lastRound: null,
              stopped: null,
              watch: {
                every: 2,
                reply: true,
                instructions: '',
                task: 'feedc0ffee13',
              },
              ended: null,
              needsHuman: [],
              worktreeExists: true,
              fix: null,
            },
          ],
        },
      ],
    ]);
    const autofixCtx: AutofixPrContextValue = {
      watchIndex: indexAutofixPrWatches(lists, new Map([['', '/tmp/project']])),
      lists,
      error: null,
      loaded: true,
      reload: vi.fn().mockResolvedValue(undefined),
      canStartInWorkspace: () => true,
      startInNewSession,
      openWatch,
    };

    active.sessions = [
      makeSession('s1', {
        prs: [
          {
            number: 100,
            url: 'https://github.com/o/r/pull/100',
            state: 'merged',
          },
          {
            number: 101,
            url: 'https://github.com/o/r/pull/101',
            state: 'open',
          },
          {
            number: 102,
            url: 'https://github.com/o/r/pull/102',
            state: 'open',
          },
          {
            number: 103,
            url: 'https://github.com/o/r/pull/103',
            state: 'open',
          },
        ],
      }),
    ];
    active.data = active.sessions;
    renderSidebar({ autofixCtx });
    await flushSidebar();

    let menu = await openSessionMenu();
    expect(menuItem(menu, 'Autofix PR #100')).toBeUndefined();
    const startItem = menuItem(menu, 'Autofix PR #101');
    const watchItem = menuItem(menu, 'PR #102 watch (Watching)');
    const resumeItem = menuItem(menu, 'Resume autofix PR #103');
    expect(startItem).not.toBeUndefined();
    expect(watchItem).not.toBeUndefined();
    expect(resumeItem).not.toBeUndefined();

    act(() => click(startItem!));
    await flushSidebar();
    expect(startInNewSession).toHaveBeenCalledWith({
      prompt: '/autofix-pr https://github.com/o/r/pull/101',
      workspaceCwd: '/tmp/project',
      sessionTitle: 'Autofix PR #101',
    });

    menu = await openSessionMenu();
    act(() => click(menuItem(menu, 'PR #102 watch (Watching)')!));
    await flushSidebar();
    expect(openWatch).toHaveBeenCalledWith(
      expect.objectContaining({ phase: 'watching' }),
    );

    menu = await openSessionMenu();
    act(() => click(menuItem(menu, 'Resume autofix PR #103')!));
    await flushSidebar();
    expect(startInNewSession).toHaveBeenLastCalledWith({
      prompt: '/autofix-pr resume 103',
      workspaceCwd: '/tmp/project',
      sessionTitle: 'Autofix PR #103',
    });
  });

  // 【補足】サイドバーのナビゲーション項目「PR watches」に出すバッジを検証する:
  //   1. アクティブな監視が 1 件 → aria-label「PR watches · 1 active」、data-pr-watches-active に「1」
  //   2. 人間の判断待ち（needsHuman）が 2 件 → 「2 waiting for you」、data-pr-watches-attention に「2」
  //      （注意を要する状態はアクティブ件数より優先して表示される）
  //   3. サイドバー折りたたみ時は数字ではなくアイコン角のドットになる（テキストは空）が、
  //      aria-label には件数が残りスクリーンリーダーで読める
  it('shows active and needsHuman indicators on the PR watches navigation item in expanded and collapsed states', async () => {
    const activeLists = new Map([
      [
        '',
        {
          available: true,
          watches: [
            {
              pr: 10,
              repo: 'o/r',
              host: 'github.com',
              url: 'https://github.com/o/r/pull/10',
              headRefName: 'feat',
              headSha: 'a'.repeat(40),
              pushes: 0,
              maxPushes: 10,
              session: 's1',
              preparedAt: null,
              lastCheck: null,
              checkedRecently: true,
              lastRound: null,
              stopped: null,
              watch: {
                every: 2,
                reply: true,
                instructions: '',
                task: 'feedc0ffee12',
              },
              ended: null,
              needsHuman: [],
              worktreeExists: true,
              fix: null,
            },
          ],
        },
      ],
    ]);
    const activeCtx: AutofixPrContextValue = {
      watchIndex: indexAutofixPrWatches(activeLists),
      lists: activeLists,
      error: null,
      loaded: true,
      reload: vi.fn().mockResolvedValue(undefined),
      canStartInWorkspace: () => true,
      startInNewSession: vi.fn().mockResolvedValue(undefined),
      openWatch: vi.fn().mockResolvedValue(undefined),
    };

    renderSidebar({ onOpenPrWatches: vi.fn(), autofixCtx: activeCtx });
    await flushSidebar();
    const activeBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="PR watches · 1 active"]',
    );
    expect(activeBtn).not.toBeNull();
    expect(
      activeBtn?.querySelector('[data-pr-watches-active]')?.textContent,
    ).toBe('1');

    const attentionLists = new Map([
      [
        '',
        {
          available: true,
          watches: [
            {
              ...activeLists.get('')!.watches[0]!,
              needsHuman: [
                {
                  sha: 'a'.repeat(40),
                  at: '2026-11-28T00:00:00Z',
                  text: 'Decision A',
                },
                {
                  sha: 'a'.repeat(40),
                  at: '2026-11-28T00:01:00Z',
                  text: 'Decision B',
                },
              ],
            },
          ],
        },
      ],
    ]);
    const attentionCtx: AutofixPrContextValue = {
      ...activeCtx,
      watchIndex: indexAutofixPrWatches(attentionLists),
      lists: attentionLists,
    };

    renderSidebar({ onOpenPrWatches: vi.fn(), autofixCtx: attentionCtx });
    await flushSidebar();
    const attentionBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="PR watches · 2 waiting for you"]',
    );
    expect(attentionBtn).not.toBeNull();
    expect(
      attentionBtn?.querySelector('[data-pr-watches-attention]')?.textContent,
    ).toBe('2');

    // Collapsed sidebar renders the icon-corner dot instead of a text count.
    // （訳: 折りたたんだサイドバーでは、件数テキストの代わりにアイコンの角にドットを描画する。）
    renderSidebar({
      collapsed: true,
      onOpenPrWatches: vi.fn(),
      autofixCtx: attentionCtx,
    });
    await flushSidebar();
    const collapsedBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="PR watches · 2 waiting for you"]',
    );
    expect(collapsedBtn).not.toBeNull();
    expect(
      collapsedBtn?.querySelector('[data-pr-watches-attention]')?.textContent,
    ).toBe('');
  });

  // 【補足】Autofix 項目の細かな条件を検証する:
  //   1. 監視データが別ワークスペース（'second' → /tmp/second のクローン）にある PR は、
  //      セッションのワークスペースではなく監視のクローン側 workspaceCwd で新セッションを開始する
  //   2. inPlace: true の監視（#202）を再起動するときは `--in-place --watch` オプションを引き継ぐ
  //   3. 監視側で merged と記録された PR（#203）は、セッション上の state が open でも項目を出さない
  //   4. 監視状態の読み込み中（loaded=false）は、誤った「新規開始」を出さないよう Autofix 項目を隠す
  it('prefers the watch clone workspaceCwd, preserves --in-place --watch, suppresses merged watches, and gates on loaded state in the session menu', async () => {
    const startInNewSession = vi.fn().mockResolvedValue(undefined);
    const lists = new Map([
      ['', { available: true, watches: [] }],
      [
        'second',
        {
          available: true,
          watches: [
            {
              pr: 201,
              repo: 'o/r',
              host: 'github.com',
              url: 'https://github.com/o/r/pull/201',
              headRefName: 'feat/idle-other',
              headSha: 'a'.repeat(40),
              pushes: 1,
              maxPushes: 10,
              session: 'idle-sess',
              preparedAt: null,
              lastCheck: null,
              checkedRecently: false,
              lastRound: null,
              stopped: null,
              watch: {
                every: 2,
                reply: true,
                instructions: '',
                task: 'feedc0ffee21',
              },
              ended: null,
              needsHuman: [],
              worktreeExists: true,
              fix: null,
            },
            {
              pr: 202,
              repo: 'o/r',
              host: 'github.com',
              url: 'https://github.com/o/r/pull/202',
              headRefName: 'feat/in-place',
              headSha: 'a'.repeat(40),
              pushes: 0,
              maxPushes: 10,
              session: 'inplace-sess',
              preparedAt: null,
              lastCheck: null,
              checkedRecently: false,
              lastRound: null,
              stopped: null,
              watch: null,
              inPlace: true,
              ended: null,
              needsHuman: [],
              worktreeExists: true,
              fix: null,
            },
            {
              pr: 203,
              repo: 'o/r',
              host: 'github.com',
              url: 'https://github.com/o/r/pull/203',
              headRefName: 'feat/merged',
              headSha: 'a'.repeat(40),
              pushes: 1,
              maxPushes: 10,
              session: 'merged-sess',
              preparedAt: null,
              lastCheck: null,
              checkedRecently: false,
              lastRound: null,
              stopped: 'merged' as const,
              watch: null,
              ended: null,
              needsHuman: [],
              worktreeExists: false,
              fix: null,
            },
          ],
        },
      ],
    ]);
    const ctx: AutofixPrContextValue = {
      watchIndex: indexAutofixPrWatches(
        lists,
        new Map([
          ['', '/tmp/project'],
          ['second', '/tmp/second'],
        ]),
      ),
      lists,
      error: null,
      loaded: true,
      reload: vi.fn().mockResolvedValue(undefined),
      canStartInWorkspace: (cwd) => cwd === '/tmp/second',
      startInNewSession,
      openWatch: vi.fn().mockResolvedValue(undefined),
    };

    active.sessions = [
      makeSession('s-cross', {
        prs: [
          {
            number: 201,
            url: 'https://github.com/o/r/pull/201',
            state: 'open',
          },
          {
            number: 202,
            url: 'https://github.com/o/r/pull/202',
            state: 'open',
          },
          {
            number: 203,
            url: 'https://github.com/o/r/pull/203',
            state: 'open',
          },
        ],
      }),
    ];
    active.data = active.sessions;
    renderSidebar({ autofixCtx: ctx });
    await flushSidebar();

    let menu = await openSessionMenu();
    // Merged watch suppresses menu item even when session PR state is still 'open'.
    // （訳: セッション側の PR 状態がまだ 'open' でも、監視側が merged ならメニュー項目を出さない。）
    expect(menuItem(menu, 'Autofix PR #203')).toBeUndefined();
    const resumeItem = menuItem(menu, 'Resume autofix PR #201')!;
    const restartInPlaceItem = menuItem(menu, 'Autofix PR #202')!;
    expect(resumeItem).not.toBeUndefined();
    expect(restartInPlaceItem).not.toBeUndefined();

    act(() => click(resumeItem));
    await flushSidebar();
    expect(startInNewSession).toHaveBeenLastCalledWith({
      prompt: '/autofix-pr resume 201',
      workspaceCwd: '/tmp/second',
      sessionTitle: 'Autofix PR #201',
    });

    menu = await openSessionMenu();
    act(() => click(menuItem(menu, 'Autofix PR #202')!));
    await flushSidebar();
    expect(startInNewSession).toHaveBeenLastCalledWith({
      prompt: '/autofix-pr https://github.com/o/r/pull/202 --in-place --watch',
      workspaceCwd: '/tmp/second',
      sessionTitle: 'Autofix PR #202',
    });

    // While watch state is still loading (!loaded), unwatched PRs do not show Autofix.
    // （訳: 監視状態の読み込み中（!loaded）は、監視されていない PR に Autofix を表示しない。）
    renderSidebar({
      autofixCtx: {
        ...ctx,
        watchIndex: new Map(),
        loaded: false,
        canStartInWorkspace: () => true,
      },
    });
    await flushSidebar();
    menu = await openSessionMenu();
    expect(menuItem(menu, 'Autofix PR #201')).toBeUndefined();
  });

  // 【補足】アクティブな監視の状態ラベルを区別して表示することを検証する:
  //   - #301: needsHuman が 2 件 → 「Needs you (2)」（人間の判断待ち）
  //   - #302: fix.fresh=true → 「Fixing」（新しい修正を実行中）
  //   - #303: fix.fresh=false → 「Retrying」（セッションが残した放棄済みの修正 'abandonedFix' で、
  //     次の監視ラウンドでやり直される。utils/autofixPrWatches.ts の watchPhase() 参照）
  it('distinguishes Needs you, Fixing, and Retrying active watch statuses in the session overflow menu', async () => {
    const lists = new Map([
      [
        '',
        {
          available: true,
          watches: [
            {
              pr: 301,
              repo: 'o/r',
              host: 'github.com',
              url: 'https://github.com/o/r/pull/301',
              headRefName: 'feat/needs',
              headSha: 'a'.repeat(40),
              pushes: 1,
              maxPushes: 10,
              session: 's-needs',
              preparedAt: null,
              lastCheck: null,
              checkedRecently: true,
              lastRound: null,
              stopped: null,
              watch: {
                every: 2,
                reply: true,
                instructions: '',
                task: 'feedc0ffee31',
              },
              ended: null,
              needsHuman: [
                {
                  sha: 'a'.repeat(40),
                  at: '2026-11-28T00:00:00Z',
                  text: 'Need A',
                },
                {
                  sha: 'a'.repeat(40),
                  at: '2026-11-28T00:01:00Z',
                  text: 'Need B',
                },
              ],
              worktreeExists: true,
              fix: null,
            },
            {
              pr: 302,
              repo: 'o/r',
              host: 'github.com',
              url: 'https://github.com/o/r/pull/302',
              headRefName: 'feat/fix',
              headSha: 'a'.repeat(40),
              pushes: 1,
              maxPushes: 10,
              session: 's-fix',
              preparedAt: null,
              lastCheck: null,
              checkedRecently: true,
              lastRound: null,
              stopped: null,
              watch: {
                every: 2,
                reply: true,
                instructions: '',
                task: 'feedc0ffee32',
              },
              ended: null,
              needsHuman: [],
              worktreeExists: true,
              fix: { attempt: '0123456789ab', startedAt: null, fresh: true },
            },
            {
              pr: 303,
              repo: 'o/r',
              host: 'github.com',
              url: 'https://github.com/o/r/pull/303',
              headRefName: 'feat/retry',
              headSha: 'a'.repeat(40),
              pushes: 1,
              maxPushes: 10,
              session: 's-retry',
              preparedAt: null,
              lastCheck: null,
              checkedRecently: true,
              lastRound: null,
              stopped: null,
              watch: {
                every: 2,
                reply: true,
                instructions: '',
                task: 'feedc0ffee33',
              },
              ended: null,
              needsHuman: [],
              worktreeExists: true,
              fix: { attempt: '0123456789ab', startedAt: null, fresh: false },
            },
          ],
        },
      ],
    ]);
    const ctx: AutofixPrContextValue = {
      watchIndex: indexAutofixPrWatches(lists, new Map([['', '/tmp/project']])),
      lists,
      error: null,
      loaded: true,
      reload: vi.fn().mockResolvedValue(undefined),
      canStartInWorkspace: () => true,
      startInNewSession: vi.fn().mockResolvedValue(undefined),
      openWatch: vi.fn().mockResolvedValue(undefined),
    };
    active.sessions = [
      makeSession('s-statuses', {
        prs: [
          {
            number: 301,
            url: 'https://github.com/o/r/pull/301',
            state: 'open',
          },
          {
            number: 302,
            url: 'https://github.com/o/r/pull/302',
            state: 'open',
          },
          {
            number: 303,
            url: 'https://github.com/o/r/pull/303',
            state: 'open',
          },
        ],
      }),
    ];
    active.data = active.sessions;
    renderSidebar({ autofixCtx: ctx });
    await flushSidebar();

    const menu = await openSessionMenu();
    expect(menuItem(menu, 'PR #301 watch (Needs you (2))')).not.toBeUndefined();
    expect(menuItem(menu, 'PR #302 watch (Fixing)')).not.toBeUndefined();
    expect(menuItem(menu, 'PR #303 watch (Retrying)')).not.toBeUndefined();
  });
});
