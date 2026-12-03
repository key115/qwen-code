// @vitest-environment jsdom

// 【補足】このファイルの役割: main.tsx が export する StandaloneApp（スタンドアロン版 Web Shell のルートコンポーネント）のテスト。
// StandaloneApp は、WorkspaceSessionProvider に「スタンドアロン版の既定設定」（サイドバー項目、右パネル項目、
// テーマ・言語、ブランド、Managed プロバイダーなど）を詰めた webShellProps を渡し、さらにエラー境界
// （描画エラー時の「再読み込み」画面）やドキュメントのタイトル・favicon・テーマクラスの同期も担う。
// ここでは WorkspaceSessionProvider をモックして渡された props を testState.props に捕まえ、
// その中身と document 側の副作用を検証する。
// （1 行目の @vitest-environment jsdom は jsdom 環境で実行する指定）
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonProductSessionContext } from '@qwen-code/web-shell/daemon-react-sdk';
import type { WebShellProps } from './App';
import type { WebShellRightPanelItem } from './customization';
import { createJavaManagedAgentProvider } from './components/managed/java-managed-agent-provider';
import { useBrowserNotificationSettings } from './browser-turn-notifications';
import type { WebShellResolvedBrand } from './brandContext';
import { extractInlineScript, readIndexHtml } from './test/indexHtmlTestUtils';

// モックの WorkspaceSessionProvider が受け取る props のうち、テストで確認するものの型。
// chromeTheme / chromeLanguage は、アプリ本体の設定とは別に「ページ外枠（document）用」に渡される既定値。
interface CapturedWorkspaceSessionProps {
  urlNavigation?: { basePath?: string };
  sessionId?: string;
  workspaceId?: string;
  sessionContext?: DaemonProductSessionContext;
  chromeTheme?: WebShellProps['theme'];
  chromeLanguage?: WebShellProps['language'];
  webShellProps: WebShellProps;
}

// モックとテストで共有する状態（vi.hoisted で vi.mock より先に初期化される）。
// - props: 最後に WorkspaceSessionProvider に渡された props
// - notificationEnabled: ブラウザ通知設定の有効/無効（コンテキストから読んだ値）
// - throwOnRender: true なら描画時に例外を投げ、エラー境界の挙動を試す
// - tokenSurvivesReload: トークンがページ再読み込み後も残るか（hasReloadSurvivableDaemonToken の戻り値）
// - renderCount: 描画回数（再試行で再描画されたかの確認用）
const testState = vi.hoisted(() => ({
  props: undefined as CapturedWorkspaceSessionProps | undefined,
  notificationEnabled: undefined as boolean | undefined,
  throwOnRender: false,
  tokenSurvivesReload: true,
  renderCount: 0,
}));

// main.tsx はモジュール読み込み時に main() で ReactDOM.createRoot(...).render を呼ぶので、
// default export を何もしない偽物に差し替えて、テスト側の描画と干渉しないようにする。
vi.mock('react-dom/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-dom/client')>()),
  default: { createRoot: () => ({ render: vi.fn() }) },
}));
vi.mock('./ManagedAgentWebShell', () => ({ ManagedAgentWebShell: () => null }));
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  DaemonWorkspaceProvider: ({ children }: { children: ReactNode }) => children,
}));
// WorkspaceSessionProvider を、props を記録するだけ（必要なら例外を投げる）のモックにする。
vi.mock('./components/WorkspaceSessionProvider', () => ({
  WorkspaceSessionProvider: (props: CapturedWorkspaceSessionProps) => {
    testState.renderCount += 1;
    if (testState.throwOnRender) {
      throw new Error('render boom');
    }
    testState.props = props;
    testState.notificationEnabled = useBrowserNotificationSettings()?.enabled;
    return null;
  },
}));
// daemon 接続設定のモック。トークンは常に 'token'。
vi.mock('./config/daemon', () => ({
  getDaemonBaseUrl: () => '',
  getFanoutOrigins: () => [],
  syncFanoutParams: vi.fn(),
  getAllowedDaemonOrigin: (value: string) => value,
  confirmDaemonTarget: vi.fn(),
  isKnownDaemonTarget: () => false,
  getDaemonToken: () => 'token',
  hasReloadSurvivableDaemonToken: () => testState.tokenSurvivesReload,
  navigateToDaemon: vi.fn(),
  persistDaemonToken: vi.fn(),
  removeDaemonTokenFromUrl: vi.fn(),
  waitForDaemonTokenMessage: vi.fn(),
}));

// 【補足】vi.mock はファイル先頭に巻き上げられるので、この import はモック適用済みの main.tsx を読み込む。
import { StandaloneApp } from './main';

describe('StandaloneApp', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    testState.props = undefined;
    testState.throwOnRender = false;
    testState.tokenSurvivesReload = true;
    testState.renderCount = 0;
    delete (window as Window & { __QWEN_CODE_MACOS_TITLEBAR__?: boolean })
      .__QWEN_CODE_MACOS_TITLEBAR__;
    window.history.replaceState(null, '', '/');
    // jsdom's document is shared across the file; never let one test's
    // document chrome leak into the next test's assertions.
    // jsdom の document はファイル内のテストで共有される。あるテストの document の外枠設定（テーマクラス等）が
    // 次のテストのアサーションに漏れないようにする。
    document.documentElement.classList.remove(
      'theme-dark',
      'theme-light',
      'dark',
    );
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
    // A failing assertion mid-test must not leak the console.error spy into
    // later tests in this file.
    // テスト途中でアサーションが失敗しても、console.error のスパイを後続テストに残さない。
    vi.restoreAllMocks();
  });

  // スタンドアロン版ではツール呼び出し（tool calls）の表示が有効になっていること。
  it('enables the tool calls entry in the standalone app', () => {
    act(() => root.render(<StandaloneApp daemonToken="token" />));
    expect(testState.props?.webShellProps.showToolCalls).toBe(true);
  });

  // スタンドアロン版のサイドバー既定項目に Agents が含まれること。
  it('offers the sidebar defaults, including Agents, in the standalone shell', () => {
    act(() => root.render(<StandaloneApp daemonToken="token" />));
    const sidebar = testState.props?.webShellProps.sidebar;
    const items =
      sidebar && typeof sidebar === 'object' ? sidebar.primaryNav?.items : [];
    expect(items).toContain('agents');
  });

  // 右パネルのすべての項目（Change overview を含む）が提供されていること。
  it('offers every right-panel item, including Change overview, in the standalone shell', () => {
    act(() => root.render(<StandaloneApp daemonToken="token" />));
    const items = testState.props?.webShellProps.rightPanel?.items ?? [];
    // The shipped standalone entry must list every WebShellRightPanelItem;
    // the explicit list wins over App's default, so omitting an entry here
    // (e.g. changeOverview) makes that whole feature unreachable. The
    // expectation is exhaustive BY TYPE: a new union member missing from this
    // Record is a type error, where a hand-copied array would stay green.
    // 出荷されるスタンドアロンのエントリは WebShellRightPanelItem のすべてを列挙しなければならない。
    // 明示的なリストは App の既定より優先されるため、ここで項目（例: changeOverview）を落とすと
    // その機能全体に到達できなくなる。期待値は「型によって」網羅的である: ユニオン型に新しいメンバーを
    // 追加してこの Record に無ければ型エラーになるが、手で写した配列ならテストは緑のままになってしまう。
    // 【補足】Record<K, V> は「K のすべてのキーを持つオブジェクト型」。キーの漏れをコンパイル時に検出できる。
    const EXPECTED: Record<WebShellRightPanelItem, true> = {
      files: true,
      review: true,
      sideTask: true,
      terminal: true,
      webPreview: true,
      trajectory: true,
      changeOverview: true,
    };
    for (const item of Object.keys(EXPECTED) as WebShellRightPanelItem[]) {
      expect(items).toContain(item);
    }
  });

  // 描画エラー時のエラー境界で「Reload page」ボタンを押すと location.reload() が呼ばれること。
  it('reloads the page when the root error fallback retry is clicked', () => {
    testState.throwOnRender = true;
    const reload = vi.fn();
    vi.stubGlobal('location', { ...window.location, reload });
    // The boundary logs the caught error; keep the test output clean. （境界は捕捉したエラーをログに出すので、テスト出力を汚さないよう抑止する）
    vi.spyOn(console, 'error').mockImplementation(() => {});

    act(() => root.render(<StandaloneApp daemonToken="token" />));

    const retry = container.querySelector('button');
    expect(retry?.textContent).toBe('Reload page');
    expect(reload).not.toHaveBeenCalled();

    act(() => {
      retry?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(reload).toHaveBeenCalledTimes(1);
  });

  // トークンが再読み込み後に残らない（URL やメモリにしか無い）場合、再読み込みすると認証情報を失うので、
  // ボタンは「Try again」になり、ページを再読み込みせずにその場で再描画（リセット）すること。
  it('falls back to an in-place reset when the token cannot survive a reload', () => {
    testState.throwOnRender = true;
    testState.tokenSurvivesReload = false;
    const reload = vi.fn();
    vi.stubGlobal('location', { ...window.location, reload });
    vi.spyOn(console, 'error').mockImplementation(() => {});

    act(() => root.render(<StandaloneApp daemonToken="token" />));

    const retry = container.querySelector('button');
    expect(retry?.textContent).toBe('Try again');
    // React replays a throwing render before the boundary catches it, so pin
    // the delta across the retry, not an absolute render count.
    // React はエラー境界が捕捉する前に、例外を投げた描画を再実行する。そのため描画回数の絶対値ではなく、
    // 再試行の前後での差分で確認する。
    const rendersBeforeRetry = testState.renderCount;

    // The transient cause is gone by the time the user retries. （ユーザーが再試行する頃には、一時的な原因は解消している想定）
    testState.throwOnRender = false;
    act(() => {
      retry?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(reload).not.toHaveBeenCalled();
    expect(testState.renderCount).toBeGreaterThan(rendersBeforeRetry);
    expect(container.querySelector('button')).toBeNull();
  });

  // 起動時にトークンが無かった場合（トークン不要の信頼されたループバック接続）は、
  // 再読み込みで失うものが無いので「Reload page」で再読み込みしてよいこと。
  it('reloads even without a survivable token when no token was resolved at boot', () => {
    // Tokenless trusted loopback: nothing a reload could strand. （トークン不要の信頼されたループバック接続: 再読み込みで取り残されるものが何も無い）
    testState.throwOnRender = true;
    testState.tokenSurvivesReload = false;
    const reload = vi.fn();
    vi.stubGlobal('location', { ...window.location, reload });
    vi.spyOn(console, 'error').mockImplementation(() => {});

    act(() => root.render(<StandaloneApp daemonToken={undefined} />));

    const retry = container.querySelector('button');
    expect(retry?.textContent).toBe('Reload page');
    expect(reload).not.toHaveBeenCalled();

    act(() => {
      retry?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(reload).toHaveBeenCalledTimes(1);
  });

  // 再読み込みによる再試行でも、現在のテーマと言語を URL パラメーターで引き継ぎ、
  // 現在表示中のセッション URL に戻ること。
  it('carries the live theme and language across a reload retry', () => {
    window.history.replaceState(null, '', '/?theme=light&language=zh-CN');
    act(() => root.render(<StandaloneApp daemonToken="token" />));

    // Boot consumes the one-shot params, then strips them from the URL. （起動時に一回限りのパラメーターを読み取り、その後 URL から取り除く）
    expect(window.location.search).not.toContain('theme=');
    expect(testState.props?.webShellProps.theme).toBe('light');
    expect(testState.props?.webShellProps.language).toBe('zh-CN');

    window.history.replaceState(
      window.history.state,
      '',
      '/session/session-2?workspace=workspace-1',
    );
    testState.throwOnRender = true;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    act(() => root.render(<StandaloneApp daemonToken="token" />));

    // Stub after the last navigation so the snapshot href is current —
    // the handler builds the reload URL from window.location.href.
    // location のスタブは最後の遷移の後に行い、スナップショットされる href を最新にする。
    // ハンドラーは window.location.href から再読み込み用 URL を組み立てるため。
    const reload = vi.fn();
    vi.stubGlobal('location', { ...window.location, reload });
    const replaceState = vi.spyOn(window.history, 'replaceState');

    const retry = container.querySelector('button');
    expect(retry?.textContent).toBe('重新加载');

    act(() => {
      retry?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(reload).toHaveBeenCalledTimes(1);
    const reloadUrl = String(replaceState.mock.calls.at(-1)?.[2]);
    expect(reloadUrl).toContain('theme=light');
    expect(reloadUrl).toContain('language=zh-CN');
    // The reload must land on the live session URL, not a stale snapshot. （再読み込み先は古いスナップショットではなく、現在のセッション URL でなければならない）
    expect(reloadUrl).toContain('session-2');
    expect(reloadUrl).toContain('workspace=workspace-1');
  });

  // アプリ本体へはテーマ・言語の「意見なし」（undefined）を渡しつつ、document の外枠用には既定値
  // （ダーク・ブラウザの言語）を別チャネル（chromeTheme / chromeLanguage）で渡すこと（Issue #11955）。
  it('passes no app opinion while retaining standalone document defaults (#11955)', () => {
    // "No opinion" (undefined) lets App resolve the daemon's effective
    // ui.theme / general.language. The concrete document fallbacks stay on
    // the separate chrome channel, where they cannot shadow settings.json.
    // 「意見なし」（undefined）にすることで、App は daemon 側で有効な ui.theme / general.language を採用できる。
    // 具体的な document 用の既定値は別の chrome チャネルに置かれ、settings.json の値を覆い隠さない。
    window.localStorage.clear();
    vi.spyOn(navigator, 'language', 'get').mockReturnValue('zh-CN');
    act(() => root.render(<StandaloneApp daemonToken="token" />));

    expect(testState.props?.webShellProps.theme).toBeUndefined();
    expect(testState.props?.webShellProps.language).toBeUndefined();
    expect(testState.props?.chromeTheme).toBe('dark');
    expect(testState.props?.chromeLanguage).toBe('zh-CN');
    expect(document.documentElement.classList.contains('theme-dark')).toBe(
      true,
    );
    expect(document.documentElement.classList.contains('dark')).toBe(true);
  });

  // ユーザーがアプリ内で以前選んだ値（localStorage に保存）は、エントリの「意見」として渡され続けること。
  it('keeps the stored theme and language as the entry opinion', () => {
    // Regression guard for the host-override contract: a value the user
    // previously chose in-app must keep winning over settings.json.
    // ホストによる上書き契約の回帰防止: ユーザーが以前アプリ内で選んだ値は、settings.json より優先され続けなければならない。
    window.localStorage.setItem('qwen-code-web-shell-theme', 'light');
    window.localStorage.setItem('qwen-code-web-shell-language', 'zh-CN');
    act(() => root.render(<StandaloneApp daemonToken="token" />));

    expect(testState.props?.webShellProps.theme).toBe('light');
    expect(testState.props?.webShellProps.language).toBe('zh-CN');
    window.localStorage.clear();
  });

  // 設定から解決された値（onThemeResolved / onLanguageResolved）は document の外枠に反映するが、
  // アプリへの「意見」として採用したり localStorage に保存したりはしないこと。
  it('syncs document chrome to settings-resolved values without adopting them as its opinion', () => {
    window.localStorage.clear();
    document.documentElement.classList.add('theme-dark', 'dark');
    act(() => root.render(<StandaloneApp daemonToken="token" />));
    expect(document.documentElement.classList.contains('theme-dark')).toBe(
      true,
    );

    act(() => {
      testState.props?.webShellProps.onThemeResolved?.('light');
    });

    expect(document.documentElement.classList.contains('theme-light')).toBe(
      true,
    );
    expect(document.documentElement.classList.contains('dark')).toBe(false);
    // The resolved value stays settings-owned: never re-issued as a host
    // prop and never written to localStorage, or the next settings.json
    // edit would be shadowed by the stale copy.
    // 解決された値は設定（settings）の所有物のまま: ホストの prop として再発行したり localStorage に書いたりしない。
    // そうしないと、次に settings.json を編集したとき、古いコピーがそれを覆い隠してしまう。
    expect(testState.props?.webShellProps.theme).toBeUndefined();
    expect(testState.props?.chromeTheme).toBe('light');
    expect(window.localStorage.getItem('qwen-code-web-shell-theme')).toBeNull();

    act(() => {
      testState.props?.webShellProps.onLanguageResolved?.('zh-CN');
    });

    expect(testState.props?.webShellProps.language).toBeUndefined();
    expect(testState.props?.chromeLanguage).toBe('zh-CN');
    expect(
      window.localStorage.getItem('qwen-code-web-shell-language'),
    ).toBeNull();
  });

  // アプリ内でユーザーが明示的にテーマを選んだ場合（onThemeChange）は、意見として採用し localStorage に保存すること。
  it('adopts and persists an in-app theme choice as the entry opinion', () => {
    window.localStorage.clear();
    act(() => root.render(<StandaloneApp daemonToken="token" />));

    act(() => {
      testState.props?.webShellProps.onThemeChange?.('light');
    });

    expect(testState.props?.webShellProps.theme).toBe('light');
    expect(window.localStorage.getItem('qwen-code-web-shell-theme')).toBe(
      'light',
    );
    expect(document.documentElement.classList.contains('theme-light')).toBe(
      true,
    );
    window.localStorage.clear();
  });

  // ブラウザ通知の既定値: 保存値が無ければ有効、'false' が保存されていれば無効、'true' なら有効。
  // 【補足】vi.spyOn(Storage.prototype, 'getItem') で localStorage.getItem の戻り値を差し替えている。
  it.each([
    [null, true],
    ['false', false],
    ['true', true],
  ])(
    'uses the standalone default unless the browser has saved %s',
    (stored, enabled) => {
      vi.spyOn(Storage.prototype, 'getItem').mockReturnValue(stored);
      act(() => root.render(<StandaloneApp daemonToken="token" />));
      expect(testState.notificationEnabled).toBe(enabled);
    },
  );

  // URL の管理は共有の境界（WorkspaceSessionProvider に渡す urlNavigation）に委ね、
  // StandaloneApp 自身はセッション ID を渡したり URL を書き換えたりしないこと。
  it('delegates URL ownership to the shared provider boundary', () => {
    window.history.replaceState(null, '', '/settings?instanceId=kept');
    act(() => root.render(<StandaloneApp daemonToken="token" />));
    expect(testState.props?.urlNavigation).toEqual({ basePath: '' });
    expect(testState.props?.sessionId).toBeUndefined();
    expect(testState.props?.webShellProps.onSessionIdChange).toBeUndefined();
    expect(window.location.pathname).toBe('/settings');
    expect(window.location.search).toBe('?instanceId=kept');
  });

  // macOS デスクトップシェル（Tauri）が要求したときだけ、ドラッグ可能なタイトルバー領域
  // （data-tauri-drag-region）とクラスを付けること。
  it('reserves a draggable title bar only when the macOS shell requests it', () => {
    (
      window as Window & { __QWEN_CODE_MACOS_TITLEBAR__?: boolean }
    ).__QWEN_CODE_MACOS_TITLEBAR__ = true;

    act(() => root.render(<StandaloneApp daemonToken="token" />));

    expect(testState.props?.webShellProps.className).toBe(
      'qwen-code-macos-titlebar',
    );
    expect(container.querySelector('[data-tauri-drag-region]')).not.toBeNull();
  });
});

// ブランド（ui.brand: ホワイトラベル用の名前・ロゴ）の反映と、ページ描画前に使うキャッシュのテスト。
describe('StandaloneApp brand', () => {
  const BRAND_STORAGE_KEY = 'qwen-code-web-shell-brand';
  let container: HTMLDivElement;
  let root: Root;
  let icon: HTMLLinkElement;

  beforeEach(() => {
    testState.props = undefined;
    window.history.replaceState(null, '', '/');
    window.localStorage.clear();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    icon = document.createElement('link');
    icon.rel = 'icon';
    icon.setAttribute('href', 'data:image/svg+xml,BUILT-IN');
    document.head.appendChild(icon);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    icon.remove();
    window.localStorage.clear();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  // StandaloneApp を描画し、設定から解決されたブランドを onBrandResolved で通知するヘルパー。
  function resolveBrand(brand: WebShellResolvedBrand): void {
    act(() => root.render(<StandaloneApp daemonToken="token" />));
    act(() => {
      testState.props?.webShellProps.onBrandResolved?.(brand);
    });
  }

  // localStorage に保存されたブランドキャッシュを読み出すヘルパー（無ければ null）。
  function readCachedBrand(): unknown {
    const raw = window.localStorage.getItem(BRAND_STORAGE_KEY);
    return raw === null ? null : JSON.parse(raw);
  }

  // ブランド名がタイトルに反映され、キャッシュされること。
  it('applies the brand name to the document title and caches it', () => {
    resolveBrand({ name: 'QiuQiu Code' });

    expect(document.title).toBe('QiuQiu Code Web chat');
    expect(readCachedBrand()).toEqual({ title: 'QiuQiu Code Web chat' });
  });

  // ロゴが favicon に反映され、タイトルとロゴの両方がキャッシュされること。
  it('applies the logo to the favicon and caches both', () => {
    resolveBrand({
      name: 'QiuQiu Code',
      logoDataUri: 'data:image/svg+xml,LOGO',
    });

    expect(icon.getAttribute('href')).toBe('data:image/svg+xml,LOGO');
    expect(readCachedBrand()).toEqual({
      title: 'QiuQiu Code Web chat',
      logo: 'data:image/svg+xml,LOGO',
    });
  });

  // ブランド未設定なら組み込みのタイトルに戻し、古いキャッシュを消すこと。
  it('restores the built-in title and clears the cache when no brand is configured', () => {
    window.localStorage.setItem(
      BRAND_STORAGE_KEY,
      JSON.stringify({
        title: 'QiuQiu Code Web chat',
        logo: 'data:image/svg+xml,LOGO',
      }),
    );

    resolveBrand({});

    expect(document.title).toBe('Qwen Code Web chat');
    expect(readCachedBrand()).toBeNull();
  });

  // 組み込みブランドの場合はキャッシュを書かないこと。
  it('does not write a cache entry for the built-in brand', () => {
    resolveBrand({});

    expect(readCachedBrand()).toBeNull();
  });

  // 名前だけでロゴが無い場合は favicon に触れないこと。
  it('leaves the favicon alone when only a name is configured', () => {
    // `ui.brand.name` with no logoPath is the common white-label config. If the
    // guard that keeps a logo-less brand from touching the favicon is dropped,
    // `link.href = undefined` writes the literal string "undefined" into the
    // href and blanks the tab icon.
    // ロゴパス無しの `ui.brand.name` は、よくあるホワイトラベル設定である。ロゴ無しブランドが favicon に
    // 触れないようにするガードが無くなると、`link.href = undefined` が href に文字列 "undefined" を書き込み、
    // タブのアイコンが消えてしまう。
    resolveBrand({ name: 'QiuQiu Code' });

    expect(document.title).toBe('QiuQiu Code Web chat');
    expect(icon.getAttribute('href')).toBe('data:image/svg+xml,BUILT-IN');
  });

  // 組み込みタイトルは、テスト内の別のリテラルではなく index.html の <title> と一致すること。
  it('derives the built-in title from the document, not from a parallel literal', () => {
    // The flash-free default works only while `webShellDocumentTitle(undefined)`
    // in main.tsx exactly equals index.html's static <title>. Check the two
    // copies against each other, not each against a third hard-coded literal.
    // ちらつき（flash）の無い既定表示は、main.tsx の `webShellDocumentTitle(undefined)` が
    // index.html の静的な <title> と完全に一致している間だけ機能する。2 つのコピーを、
    // 第三のハードコードしたリテラルとではなく、互いに比較する。
    const htmlTitle = /<title>([^<]+)<\/title>/.exec(readIndexHtml())?.[1];

    resolveBrand({});

    expect(htmlTitle).toBeDefined();
    expect(document.title).toBe(htmlTitle);
  });

  // main.tsx が書いたブランドキャッシュを、index.html のインラインスクリプト（描画前に実行）が
  // 正しく読めることを往復で検証する。
  it("round-trips the written cache through index.html's pre-paint script", () => {
    // The pre-paint cache is a cross-file contract: main.tsx writes an entry
    // under BRAND_STORAGE_KEY with {title, logo} fields, and index.html's
    // inline script reads it under its own literal key with its own field
    // names. Each side is otherwise pinned only against its own test's copy,
    // so a rename on either axis ships a flash of the built-in chrome with
    // the suite green. Read the entry main.tsx actually wrote — located by
    // enumeration, not by a literal — and feed it to the real inline script.
    // 描画前（pre-paint）キャッシュはファイルをまたぐ契約である: main.tsx は BRAND_STORAGE_KEY に
    // {title, logo} フィールドのエントリを書き、index.html のインラインスクリプトは独自のリテラルキーと
    // 独自のフィールド名でそれを読む。それぞれは自分のテスト内のコピーとしか照合されていないので、
    // どちらかの名前を変えるとテストは緑のまま、組み込みの外観が一瞬表示される不具合が出荷されてしまう。
    // そこで main.tsx が実際に書いたエントリを（リテラルではなく列挙で見つけて）本物のインラインスクリプトに与える。
    resolveBrand({
      name: 'QiuQiu Code',
      logoDataUri: 'data:image/svg+xml,LOGO',
    });
    expect(window.localStorage.length).toBe(1);
    const writtenKey = window.localStorage.key(0)!;
    const raw = window.localStorage.getItem(writtenKey)!;

    const script = extractInlineScript('qwen-code-web-shell-brand');
    const stubIcon = { href: 'data:image/svg+xml,BUILT-IN' };
    const stubDocument = {
      title: 'Qwen Code Web chat',
      querySelector: (selector: string) =>
        selector === 'link[rel="icon"]' ? stubIcon : null,
    };
    const stubStorage = {
      getItem: (key: string) => (key === writtenKey ? raw : null),
    };
    // 【補足】Function('localStorage', 'document', script) で、抽出したスクリプト文字列を
    // 引数 localStorage / document を持つ関数として生成し、スタブを渡して実行している。
    Function('localStorage', 'document', script)(stubStorage, stubDocument);

    expect(stubDocument.title).toBe('QiuQiu Code Web chat');
    expect(stubIcon.href).toBe('data:image/svg+xml,LOGO');
  });

  // Managed の履歴リンクで managedSession パラメーターを URL から消さないこと。
  it('keeps the managedSession parameter on a Managed history link', () => {
    window.history.replaceState(
      null,
      '',
      '/session/old-runtime?workspace=removed-workspace&managed=1&managedSession=gateway-session',
    );
    act(() => root.render(<StandaloneApp daemonToken="token" />));
    expect(
      new URLSearchParams(window.location.search).get('managedSession'),
    ).toBe('gateway-session');
  });

  // 認証済みの Managed プロバイダーが props で渡された場合は、URL のブラウザ開発用オプション
  // （?managedProvider=java&tenant=attacker）よりそれを優先してアプリ本体に渡すこと（なりすまし防止）。
  it('supplies the authenticated Managed provider to the full shell instead of browser development options', () => {
    window.history.replaceState(
      null,
      '',
      '/?managedProvider=java&tenant=attacker',
    );
    const provider = createJavaManagedAgentProvider({
      baseUrl: window.location.origin,
      productScope: 'local:installation-1',
      agentId: 'local-agent',
      enableWorkspaceBinding: true,
    });
    act(() =>
      root.render(
        <StandaloneApp daemonToken="token" managedAgentProvider={provider} />,
      ),
    );
    expect(testState.props?.webShellProps.managedAgentProvider).toBe(provider);
  });

  // 開発モードで ?managed=1&managedProvider=java が指定されたら、Java 版の Managed プロバイダーを
  // 生成してアプリに注入し、テナント ID をリクエストヘッダー（X-Qwen-Tenant-Id）に載せること。
  it('injects the Java provider into the full shell in development mode', async () => {
    window.history.replaceState(
      null,
      '',
      '/?managed=1&managedProvider=java&tenant=tenant-a',
    );
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        Response.json({ data: [], hasMore: false }),
    );
    vi.stubGlobal('fetch', fetchMock);

    act(() => root.render(<StandaloneApp daemonToken="token" />));

    const provider = testState.props?.webShellProps.managedAgentProvider;
    expect(provider?.storageKey).toBe(
      `${window.location.origin}:managed:tenant-a`,
    );

    await provider?.listSessions({ clientId: 'test-client' });
    const request = fetchMock.mock.calls[0]?.[1] as RequestInit | undefined;
    expect(new Headers(request?.headers).get('X-Qwen-Tenant-Id')).toBe(
      'tenant-a',
    );
  });

  // managedProvider=java が明示されない限り、Java プロバイダーは注入しない（daemon 側の Managed プロバイダーを使う）。
  it('keeps the daemon Managed provider unless Java is explicitly selected', () => {
    window.history.replaceState(null, '', '/?managed=1&tenant=tenant-a');

    act(() => root.render(<StandaloneApp daemonToken="token" />));

    expect(testState.props?.webShellProps.managedAgentProvider).toBeUndefined();
  });
});
