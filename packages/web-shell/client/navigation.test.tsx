// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  WebShellNavigationBoundary,
  useWebShellNavigation,
  type NavigationSessionProps,
} from './navigation';
import { clearRemoteWorkspaceAddStep } from './config/remote-workspace-add';
import type { WebShellProps } from './App';
import {
  buildNavigationUrl,
  readNavigationUrl,
  WEB_SHELL_PAGES,
} from './utils/navigationUrl';

// 【補足】このファイルの役割: navigation.tsx（Web Shell の URL ナビゲーション）と utils/navigationUrl.ts のテスト。
// Web Shell はホストページの basePath（例: /agentic-code）配下で、URL とアプリ状態を同期する:
// - /agentic-code/session/<id>?workspace=<ws> … チャット画面（どのセッションを開いているか）
// - /agentic-code/plugins や /settings など … 各ページ（WEB_SHELL_PAGES）
// WebShellNavigationBoundary（components/WorkspaceSessionProvider.tsx から使われる）が URL を読み書きし、
// 子に「開くべきセッション（target）」と「セッション変更通知コールバック（onChange）」を渡す。
// ここでは History API（pushState / replaceState / popstate）との連携で、履歴の重複・ホスト側の状態や
// クエリの破壊・古いコールバックによる上書きが起きないことを検証する。
// (1 行目の @vitest-environment jsdom により、window.history 等が使える jsdom 環境で実行される)
//
// テスト中に最新の値を捕まえるためのモジュール変数:
// - controller: useWebShellNavigation() が返すナビゲーション操作（openPage / returnToChat など）
// - target: 境界コンポーネントが子に渡した「開くべきセッション」
// - notify: App の onSessionIdChange に相当するコールバック（セッションが変わったことを境界へ知らせる）
let controller: ReturnType<typeof useWebShellNavigation>;
let target: NavigationSessionProps;
let notify: NonNullable<WebShellProps['onSessionIdChange']>;
// フックの戻り値を controller に保存するだけの、描画しないコンポーネント。
function Capture() {
  controller = useWebShellNavigation();
  return null;
}
let root: Root;
let container: HTMLDivElement;
// 境界コンポーネントを描画（再描画）するヘルパー。
// - externalTarget: ホストが props で指定するセッション（外部指定）
// - enabled=false: URL ナビゲーションを無効化（options 未指定）したモード
// children が関数（render props パターン）なので、渡された target と onChange をここで捕まえる。
function render(externalTarget: NavigationSessionProps = {}, enabled = true) {
  act(() =>
    root.render(
      <WebShellNavigationBoundary
        options={enabled ? { basePath: '/agentic-code' } : undefined}
        externalTarget={externalTarget}
      >
        {(nextTarget, onChange) => {
          target = nextTarget;
          notify = onChange;
          return <Capture />;
        }}
      </WebShellNavigationBoundary>,
    ),
  );
}
// IS_REACT_ACT_ENVIRONMENT=true は「act() を使うテスト環境だ」と React に知らせ、警告を抑える設定。
// 各テストは URL /agentic-code、履歴 state { host: 'kept' }（ホスト側が保存した値の想定）から始める。
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  window.history.replaceState({ host: 'kept' }, '', '/agentic-code');
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

// URL の組み立て（buildNavigationUrl）と解析（readNavigationUrl）の往復変換のテスト。
describe('navigation protocol', () => {
  // 各ページへ遷移する URL を作ったとき、セッション用のクエリ（workspace / context）は消え、
  // ホスト固有のクエリ（instanceId など）とハッシュは保たれること、そして解析すると元のページに戻ること。
  it.each(WEB_SHELL_PAGES)(
    'round trips %s without session scope and preserves host query/hash',
    (page) => {
      const url = buildNavigationUrl(
        new URL(
          'https://host/agentic-code/session/a?workspace=w&context=live&instanceId=i&instanceType=dsw#host',
        ),
        { page },
        '/agentic-code/',
      );
      expect(url.pathname).toBe(`/agentic-code/${page}`);
      expect(url.search).toBe('?instanceId=i&instanceType=dsw');
      expect(url.hash).toBe('#host');
      expect(readNavigationUrl(url, '/agentic-code')).toEqual({ page });
    },
  );
  // セッション ID やワークスペース ID の特殊文字（/、空白、日本語・中国語、&）が正しくエンコード/デコードされること。
  // context クエリがある場合は workspace より優先されること（standalone/live セッションはワークスペースに属さない）。
  // さらに basePath の境界（/agentic-code-other は配下ではない）と、不正なパーセントエンコード（%E0）を
  // undefined として拒否することを検証する。
  it('encodes session and workspace, prioritizes context and enforces the base boundary', () => {
    const route = {
      page: 'chat' as const,
      sessionId: 'a/b 中文',
      workspaceId: 'w & x',
    };
    const url = buildNavigationUrl(new URL('https://host/'), route);
    expect(readNavigationUrl(url)).toEqual(route);
    url.searchParams.set('context', 'standalone');
    expect(readNavigationUrl(url)).toEqual({
      page: 'chat',
      sessionId: route.sessionId,
      context: 'standalone',
    });
    expect(
      readNavigationUrl(
        new URL('https://host/agentic-code-other/plugins'),
        '/agentic-code',
      ),
    ).toBeUndefined();
    expect(
      readNavigationUrl(
        new URL('https://host/agentic-code/session/%E0'),
        '/agentic-code',
      ),
    ).toBeUndefined();
  });
});

// ナビゲーション状態の所有権（URL・ホスト・内部状態のどれが優先されるか）に関するテスト。
describe('navigation ownership', () => {
  // 1. セッション a を開いた状態でプラグインページを開いても、背景のセッション（target）は保持される
  // 2. 履歴の state（host: 'kept'）を壊さない
  // 3. 同じページを 2 回開いても pushState は 1 回だけ（重複履歴を作らない）
  // 4. 別ページを経由してからチャットへ戻ると、元のセッション URL とクエリが復元される
  // 【補足】vi.spyOn は本物の実装を呼びつつ呼び出しを記録するスパイ（Mockito の spy に相当）。
  it('retains the background session, remembers return context, and avoids duplicate page history', () => {
    window.history.replaceState(
      { host: 'kept' },
      '',
      '/agentic-code/session/a?workspace=w&instanceId=i',
    );
    render();
    const push = vi.spyOn(window.history, 'pushState');
    act(() => controller!.openPage('plugins'));
    expect(target).toMatchObject({ sessionId: 'a', workspaceId: 'w' });
    expect(window.location.pathname).toBe('/agentic-code/plugins');
    expect(window.history.state.host).toBe('kept');
    act(() => controller!.openPage('plugins'));
    expect(push).toHaveBeenCalledTimes(1);
    act(() => controller!.openPage('settings'));
    act(() => controller!.returnToChat());
    expect(window.location.pathname).toBe('/agentic-code/session/a');
    expect(window.location.search).toBe('?instanceId=i&workspace=w');
  });
  // リモートワークスペース追加フロー（addRemoteWorkspace クエリ）の後始末をした後でも、
  // チャットへ戻ると元のセッションに戻れること。
  it('returns to the source session after remote workspace flow cleanup', () => {
    window.history.replaceState(
      { host: 'kept' },
      '',
      '/agentic-code/session/a?workspace=w',
    );
    render();
    act(() => notify('a', 'w'));
    act(() => controller!.openPage('plugins'));
    const url = new URL(location.href);
    url.searchParams.set('addRemoteWorkspace', 'browse');
    history.replaceState(history.state, '', url);
    clearRemoteWorkspaceAddStep();
    act(() => controller!.returnToChat());
    expect(location.pathname).toBe('/agentic-code/session/a');
    expect(location.search).toBe('?workspace=w');
    expect(history.state.host).toBe('kept');
  });
  // standalone / live の下書き（まだセッション ID の無い新規チャット）は context を URL に書かず、
  // daemon 接続先指定（?daemon=...）のクエリはページ往復後も保持されること。
  it.each(['standalone', 'live'] as const)(
    'keeps %s draft context out of the URL and retains the daemon',
    (kind) => {
      window.history.replaceState(
        null,
        '',
        '/agentic-code?daemon=https%3A%2F%2Fremote.example',
      );
      render();
      act(() => notify(undefined, undefined, undefined, { kind }));
      expect(location.pathname).toBe('/agentic-code');
      expect(new URL(location.href).searchParams.has('context')).toBe(false);
      act(() => controller!.openPage('settings'));
      act(() => controller!.returnToChat());
      expect(new URL(location.href).searchParams.get('daemon')).toBe(
        'https://remote.example',
      );
    },
  );
  // URL にセッション ID があり、ホストが standalone コンテキストを指定している場合は、URL のセッションを復元すること。
  it('restores a URL session when the host provides standalone context', () => {
    window.history.replaceState(
      null,
      '',
      '/agentic-code/session/from-url?context=standalone',
    );
    render({ sessionContext: { kind: 'standalone' } });
    expect(target).toEqual({
      sessionId: 'from-url',
      workspaceId: undefined,
      sessionContext: { kind: 'standalone' },
    });
    expect(location.pathname).toBe('/agentic-code/session/from-url');
  });
  // URL が下書き（セッション ID なし）の場合は、ホスト指定のコンテキストを採用し、変更にも追従すること。
  it('preserves standalone context for a URL draft', () => {
    window.history.replaceState(null, '', '/agentic-code/?context=standalone');
    render({ sessionContext: { kind: 'standalone' } });
    expect(target).toEqual({ sessionContext: { kind: 'standalone' } });
    render({ sessionContext: { kind: 'live' } });
    expect(target).toEqual({ sessionContext: { kind: 'live' } });
  });
  // セッション読み込み中（beginSessionNavigation 後、まだ確定していない）にページを行き来しても、
  // 戻り先は要求されたセッション（missing / unavailable）のまま保たれること。
  it('keeps the requested origin while session loading is pending', () => {
    window.history.replaceState(null, '', '/agentic-code/session/a');
    render();
    act(() => notify('a'));
    act(() => controller!.beginSessionNavigation('missing', 'unavailable'));
    act(() => controller!.openPage('plugins'));
    act(() => controller!.openPage('settings'));
    act(() => controller!.returnToChat());
    expect(location.pathname).toBe('/agentic-code/session/missing');
    expect(location.search).toBe('?workspace=unavailable');
  });
  // 初期のセッション読み込み中に来た空のコールバック（undefined）で URL を消さないこと、
  // また正規化されたメタデータ（workspace / cwd）の確定は push ではなく replace で行い、履歴を増やさないこと。
  it('protects initial session loading from empty callbacks and replaces canonical metadata', () => {
    window.history.replaceState(
      null,
      '',
      '/agentic-code/session/a?workspace=w',
    );
    render();
    const push = vi.spyOn(window.history, 'pushState');
    act(() => notify(undefined));
    expect(window.location.pathname).toBe('/agentic-code/session/a');
    act(() => notify('a', 'w', '/work'));
    expect(push).not.toHaveBeenCalled();
    expect(target.sessionId).toBe('a');
  });
  // ページを直接開いた状態から「チャットへ戻る」と、セッション無しの空のターゲットになること。
  // ブラウザの戻る/進む（popstate）で URL から状態を復元する際は、履歴に書き込まないこと（無限ループ防止）。
  it('direct page return is an empty target and popstate does not write history', () => {
    window.history.replaceState(null, '', '/agentic-code/goals');
    render();
    act(() => controller!.returnToChat());
    expect(target.sessionId).toBeUndefined();
    window.history.replaceState(
      null,
      '',
      '/agentic-code/session/b?context=live',
    );
    const push = vi.spyOn(window.history, 'pushState');
    const replace = vi.spyOn(window.history, 'replaceState');
    act(() => window.dispatchEvent(new PopStateEvent('popstate')));
    expect(target).toMatchObject({
      sessionId: 'b',
      sessionContext: { kind: 'live' },
    });
    act(() => notify(undefined));
    expect(push).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
  });
  // standalone / live コンテキストは、ページを往復しても URL に残り、workspace クエリは無視・除去されること。
  it.each(['standalone', 'live'] as const)(
    'retains %s context across a page and return',
    (kind) => {
      window.history.replaceState(
        null,
        '',
        `/agentic-code/session/a?context=${kind}&workspace=ignored`,
      );
      render();
      expect(target.sessionContext).toEqual({ kind });
      expect(target.workspaceId).toBeUndefined();
      act(() => notify('a', undefined, undefined, { kind }));
      act(() => controller!.openPage('settings'));
      act(() => controller!.returnToChat());
      expect(new URLSearchParams(location.search).get('context')).toBe(kind);
      expect(new URLSearchParams(location.search).has('workspace')).toBe(false);
    },
  );
  // 直接開いたページから戻った後、最初のセッション割り当て（新規セッション作成）は URL に反映されること。
  it('allows the first allocation after returning from a directly opened page', () => {
    window.history.replaceState(null, '', '/agentic-code/plugins');
    render();
    act(() => controller!.returnToChat());
    act(() => notify('new-session'));
    expect(location.pathname).toBe('/agentic-code/session/new-session');
  });

  // popstate でセッションがクリアされた後に、古いセッション a の通知が遅れて届いても URL を戻さないこと。
  it('rejects a stale session callback while replay clears the session', () => {
    window.history.replaceState(null, '', '/agentic-code/session/a');
    render();
    act(() => notify('a'));
    window.history.replaceState(null, '', '/agentic-code');
    act(() => window.dispatchEvent(new PopStateEvent('popstate')));
    act(() => notify('a'));
    expect(location.pathname).toBe('/agentic-code');
    expect(target.sessionId).toBeUndefined();
  });
  // 明示的なセッション選択（beginSessionNavigation('b')）は 1 回だけ push され、
  // その後に届く古いセッション a の通知は無視されること。
  it('pushes an explicit session selection once and ignores stale callbacks', () => {
    window.history.replaceState(null, '', '/agentic-code/session/a');
    render();
    act(() => notify('a'));
    act(() => controller!.openPage('plugins'));
    const push = vi.spyOn(history, 'pushState');
    act(() => controller!.beginSessionNavigation('b'));
    act(() => controller!.reconcilePage(undefined));
    act(() => notify('a'));
    expect(location.pathname).toBe('/agentic-code/session/b');
    act(() => notify('b'));
    expect(location.pathname).toBe('/agentic-code/session/b');
    expect(push).toHaveBeenCalledOnce();
  });

  // ホストが「報告されたセッションをそのまま props で返す」エコーをしても、開いているページを上書きしないこと。
  it('does not let a host echo of the reported session replace an open page', () => {
    window.history.replaceState(
      null,
      '',
      '/agentic-code/session/a?workspace=w',
    );
    render();
    act(() => notify('a', 'w', '/work'));
    act(() => controller!.openPage('settings'));
    render({ sessionId: 'a', workspaceId: 'w' });
    expect(location.pathname).toBe('/agentic-code/settings');
    expect(controller!.route.page).toBe('settings');
  });

  // 外部（ホスト props）からのターゲット変更は URL より優先されること。
  // 一方、ナビゲーション無効モード（enabled=false）では URL を一切書き換えず、コントローラーも提供されないこと。
  it('external target changes take precedence, while disabled mode leaves URLs alone', () => {
    window.history.replaceState(null, '', '/agentic-code/session/a');
    render({ sessionId: 'external' });
    expect(target.sessionId).toBe('external');
    render({ sessionId: 'next', workspaceId: 'w' });
    expect(window.location.pathname).toBe('/agentic-code/session/next');
    render({ sessionId: 'host' }, false);
    act(() => notify('other'));
    expect(controller).toBeUndefined();
    expect(target.sessionId).toBe('host');
    expect(window.location.pathname).toBe('/agentic-code/session/next');
  });
});
