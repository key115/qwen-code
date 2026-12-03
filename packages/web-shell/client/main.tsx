// Load resets before any component can import CSS modules.
// （どのコンポーネントも CSS Modules を読み込む前に、リセット CSS を先に読み込む）
// 【補足】このファイルの役割: スタンドアロン版 Web Shell（ブラウザでデーモンの URL を直接開く、
// またはデスクトップアプリの WebView で表示する形態）のエントリーポイント（index.html から読まれる）。
// 起動時に次を行う:
// 1. URL パラメータ（?daemon=, ?token=, ?theme=, ?language= 等）から接続先・認証トークン・表示設定を決める
// 2. ペアリングコード交換やトークン受信（親ウィンドウからの postMessage）で認証トークンを得る
// 3. StandaloneAuth（認証ゲート）→ StandaloneApp（各種 Provider + WorkspaceSessionProvider → App）を描画
// 4. 本番ビルドでは PWA 用 Service Worker を登録
// 埋め込み（ライブラリ）版はこのファイルを通らず、App.tsx の WebShell を直接使う。
// Managed Agent 版（hasManagedAppMarker() が true）の場合は ManagedStandaloneApp を挟む。
import './styles/globals.css';
import React from 'react';
import { scheduleServiceWorkerRegistration } from './pwa-registration.js';
import { StandaloneContext } from './config/standalone';
import { WorkspaceHostsEnabled } from './config/workspace-hosts';
import { isKnownDaemonTarget } from './config/daemon';
import { isRemoteConnectionKnown } from './config/remote-connections';
import { exchangePairingCode } from './config/pairing';
import ReactDOM from 'react-dom/client';
import { useCallback, useEffect, useState } from 'react';
import { DaemonWorkspaceProvider } from '@qwen-code/web-shell/daemon-react-sdk';
import {
  DaemonTargetProvider,
  useDaemonTarget,
  useFanoutUrlSync,
} from './config/daemon-target';
import { BrowserTurnNotifications } from './browser-turn-notifications';
import { ErrorBoundary } from './components/ErrorBoundary';
import { createJavaManagedAgentProvider } from './components/managed/java-managed-agent-provider';
import { managedDevelopmentOptions } from './components/managed/managed-development-options';
import type { ManagedAgentProvider } from './components/managed/managed-agent-provider';
import { StandaloneAuth } from './components/StandaloneAuth';
import {
  hasManagedAppMarker,
  ManagedStandaloneApp,
} from './ManagedStandaloneApp';
import { RootErrorFallback } from './components/RootErrorFallback';
import { WorkspaceSessionProvider } from './components/WorkspaceSessionProvider';
import {
  getDaemonBaseUrl,
  getDaemonToken,
  hasReloadSurvivableDaemonToken,
  removeDaemonTokenFromUrl,
  waitForDaemonTokenMessage,
} from './config/daemon';
import { loadLanguage, normalizeLanguage, type WebShellLanguage } from './i18n';
import { WebShellThemeId, type WebShellTheme } from './themeContext';
import { DEFAULT_BRAND_NAME, type WebShellResolvedBrand } from './brandContext';
import { inferStandaloneBasePath } from './utils/sessionPath';
import { isDesktopShell } from './utils/externalOpen';
import {
  DEFAULT_FOOTER_ITEMS,
  DEFAULT_PRIMARY_NAV_ITEMS,
  DESKTOP_DEFAULT_FOOTER_ITEMS,
} from './components/sidebar/WebShellSidebar';

import 'katex/dist/katex.min.css';
import './styles/standalone.css';

// 【補足】モジュール読み込み時に 1 回だけ決まる起動時定数。
// - MANAGED_APP: Managed Agent 版として配信されたページか（HTML 側の目印で判定）
// - DAEMON_BASE_URL: 接続先デーモンの URL（?daemon= 指定など。'' なら同一オリジン）
// - REQUESTED_DAEMON_TARGET: ユーザーが ?daemon= で要求した生の値
// - INVALID_DAEMON_TARGET: ?daemon= が指定されたのに有効な URL として解決できなかった
const MANAGED_APP = hasManagedAppMarker();
const DAEMON_BASE_URL = MANAGED_APP ? '' : getDaemonBaseUrl();
const REQUESTED_DAEMON_TARGET =
  (!MANAGED_APP && new URLSearchParams(window.location.search).get('daemon')) ||
  '';
const INVALID_DAEMON_TARGET =
  Boolean(REQUESTED_DAEMON_TARGET) && !DAEMON_BASE_URL;
// A `?daemon=` link can name any origin; one this browser has never connected
// to is shown for confirmation instead of being probed on load.
// （`?daemon=` 付きのリンクは任意のオリジンを指定できてしまう。このブラウザが一度も接続したことの
// ない接続先は、読み込み時にいきなり通信して確かめるのではなく、ユーザーに確認を求める表示にする）
// 【補足】悪意あるリンクで見知らぬサーバーへ自動接続（トークン送信等）させないための安全策。
const UNCONFIRMED_DAEMON_TARGET =
  Boolean(DAEMON_BASE_URL) &&
  !isKnownDaemonTarget(DAEMON_BASE_URL) &&
  !isRemoteConnectionKnown(DAEMON_BASE_URL);

// 【補足】スタンドアロン版だけで入力欄ツールバーに追加するボタン（追加メニュー・プランモード）。
// `as const` で配列を読み取り専用のリテラル型（'addMenu' | 'plan' のタプル）として扱わせる。
const STANDALONE_COMPOSER_TOOLBAR_ADDITIONS = ['addMenu', 'plan'] as const;

// 【補足】localStorage のキー。index.html の描画前スクリプトも同じキーを読み、
// React 起動前にテーマやタイトルを適用してちらつきを防ぐ。
const LANGUAGE_STORAGE_KEY = 'qwen-code-web-shell-language';
const THEME_STORAGE_KEY = 'qwen-code-web-shell-theme';
const BRAND_STORAGE_KEY = 'qwen-code-web-shell-brand';
const MACOS_TITLEBAR_CLASS = 'qwen-code-macos-titlebar';

/**
 * Cached for index.html's pre-paint script so a renamed deployment does not
 * flash the built-in title on every load. Mirrors THEME_STORAGE_KEY.
 *
 * 日本語
 * index.html の描画前（pre-paint）スクリプト用にキャッシュする値。ブランド名を変えた配備で、
 * 読み込みのたびに組み込みのタイトルが一瞬表示されないようにする。THEME_STORAGE_KEY と同じ考え方。
 */
interface StoredBrand {
  title?: string;
  logo?: string;
}

function webShellDocumentTitle(name?: string): string {
  // Truthiness, not `??`: an empty name means the built-in one, matching
  // useBrandName(), so the tab can never become " Web chat".
  // （`??` ではなく真偽値で判定する。空文字の名前は組み込み名を意味し、useBrandName() と揃えるため。
  // これでタブのタイトルが " Web chat" になることはない）
  return `${name || DEFAULT_BRAND_NAME} Web chat`;
}

const DEFAULT_DOCUMENT_TITLE = webShellDocumentTitle(undefined);

// 【補足】ブランド（タイトル・ロゴ）を localStorage に保存する。既定のタイトルでロゴも無ければ
// キャッシュを消す（次回の描画前スクリプトが組み込みの表示のままにするため）。
function storeBrand(brand: WebShellResolvedBrand): void {
  try {
    const title = webShellDocumentTitle(brand.name);
    if (title === DEFAULT_DOCUMENT_TITLE && !brand.logoDataUri) {
      window.localStorage.removeItem(BRAND_STORAGE_KEY);
      return;
    }
    const stored: StoredBrand = { title };
    if (brand.logoDataUri) stored.logo = brand.logoDataUri;
    window.localStorage.setItem(BRAND_STORAGE_KEY, JSON.stringify(stored));
  } catch {
    // Ignore storage failures in private browsing or locked-down browsers.
    // （プライベートブラウジングや制限の厳しいブラウザでのストレージ失敗は無視する）
  }
}

/**
 * Apply the resolved brand to the browser tab.
 *
 * Only the standalone entry does this: an embedded shell must not hijack its
 * host page's title or favicon. A removed logo cannot be undone here, because
 * the built-in favicon lives in index.html and is not recoverable once
 * overwritten — clearing the cache instead lets the next load restore it.
 *
 * 日本語
 * 解決済みのブランドをブラウザのタブ（タイトルとファビコン）に反映する。
 *
 * これを行うのはスタンドアロンのエントリーだけ。埋め込み版の Web Shell がホストページのタイトルや
 * ファビコンを乗っ取ってはならないため。ロゴが削除された場合はここでは元に戻せない。組み込みの
 * ファビコンは index.html にあり、一度上書きすると復元できないからである。代わりにキャッシュを
 * 消しておけば、次の読み込みで元に戻る。
 */
function applyBrandToDocument(brand: WebShellResolvedBrand): void {
  document.title = webShellDocumentTitle(brand.name);
  if (brand.logoDataUri) {
    const link = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
    if (link) link.href = brand.logoDataUri;
  }
  storeBrand(brand);
}

// 【補足】macOS のデスクトップアプリ（Tauri）が、タイトルバーをコンテンツに重ねる表示にしているかを
// ネイティブ側が埋め込んだグローバル変数で判定する。true ならドラッグ用領域とクラスを追加する。
function hasMacOSOverlayTitlebar(): boolean {
  return (
    (window as Window & { __QWEN_CODE_MACOS_TITLEBAR__?: boolean })
      .__QWEN_CODE_MACOS_TITLEBAR__ === true
  );
}

// 【補足】文字列が 'dark' / 'light' のときだけテーマ値として返す（URL や storage の不正値を除外）。
function parseTheme(value: string | null): WebShellTheme | undefined {
  if (value === WebShellThemeId.Dark || value === WebShellThemeId.Light) {
    return value;
  }
  return undefined;
}

function getThemeFromUrl(): WebShellTheme | undefined {
  const theme = new URLSearchParams(window.location.search).get('theme');
  return parseTheme(theme);
}

function readStoredTheme(): WebShellTheme | undefined {
  try {
    return parseTheme(window.localStorage.getItem(THEME_STORAGE_KEY));
  } catch {
    return undefined;
  }
}

function storeTheme(theme: WebShellTheme): void {
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // Ignore storage failures in private browsing or locked-down browsers.
    // （プライベートブラウジングや制限の厳しいブラウザでのストレージ失敗は無視する）
  }
}

/**
 * The standalone entry's own opinion on the theme: an explicit `?theme=`
 * param or a value the user previously chose in-app. `undefined` means "no
 * opinion" — App then resolves the daemon's effective `ui.theme` setting
 * instead of being shadowed by a built-in default (#11955).
 *
 * 日本語
 * テーマについてスタンドアロンのエントリー自身が持つ「意見」。明示的な `?theme=` パラメーターか、
 * ユーザーが以前アプリ内で選んだ値のどちらか。`undefined` は「意見なし」を意味し、その場合 App は
 * 組み込みの既定値で覆い隠されることなく、デーモンの実効設定 `ui.theme` を使う（#11955）。
 */
function getInitialTheme(): WebShellTheme | undefined {
  return getThemeFromUrl() ?? readStoredTheme();
}

function readStoredLanguage(): WebShellLanguage | undefined {
  try {
    const raw = window.localStorage.getItem(LANGUAGE_STORAGE_KEY);
    return raw ? normalizeLanguage(raw) : undefined;
  } catch {
    return undefined;
  }
}

function storeLanguage(language: WebShellLanguage): void {
  try {
    window.localStorage.setItem(LANGUAGE_STORAGE_KEY, language);
  } catch {
    // Ignore storage failures in private browsing or locked-down browsers.
    // （プライベートブラウジングや制限の厳しいブラウザでのストレージ失敗は無視する）
  }
}

/**
 * Same "no opinion" contract as getInitialTheme(): only an explicit
 * `?language=`/`?lang=` param or a stored in-app choice counts. Without one,
 * App falls through to the daemon's effective `general.language` setting.
 *
 * 日本語
 * getInitialTheme() と同じ「意見なし」の約束。明示的な `?language=`/`?lang=` パラメーターか、
 * 保存済みのアプリ内での選択だけを数える。どちらも無ければ App はデーモンの実効設定
 * `general.language` に従う。
 */
function getInitialLanguage(): WebShellLanguage | undefined {
  const params = new URLSearchParams(window.location.search);
  const raw = params.get('language') ?? params.get('lang');
  if (raw) return normalizeLanguage(raw);
  return readStoredLanguage();
}

// 【補足】開発時専用: `npm run dev` 中（import.meta.env.DEV）に ?managedProvider=java を付けると、
// Java 製 Managed Agent サーバー（packages/managed-agent-server）につなぐプロバイダーを作る。
// 本番ビルドでは import.meta.env.DEV が false に置換され、常に undefined になる。
// VITE_ で始まる環境変数は Vite がビルド時にクライアントへ埋め込む。
function getDevelopmentManagedAgentProvider():
  | ManagedAgentProvider
  | undefined {
  if (!import.meta.env.DEV) return undefined;
  const params = new URLSearchParams(window.location.search);
  if (params.get('managedProvider') !== 'java') return undefined;
  return createJavaManagedAgentProvider({
    baseUrl: window.location.origin,
    ...managedDevelopmentOptions(params, {
      VITE_MANAGED_AGENT_ACTOR_ID: import.meta.env[
        'VITE_MANAGED_AGENT_ACTOR_ID'
      ],
      VITE_MANAGED_AGENT_MODEL_PRESETS: import.meta.env[
        'VITE_MANAGED_AGENT_MODEL_PRESETS'
      ],
      VITE_MANAGED_AGENT_WORKSPACE_BINDING: import.meta.env[
        'VITE_MANAGED_AGENT_WORKSPACE_BINDING'
      ],
    }),
  });
}

/**
 * Interactive provider bound to the focused host (#13727): key-remount on a
 * focused-host switch. Cheaper alternatives leak the old host's session
 * context into the new one (a stale workspace cwd renders "workspace not
 * found"); only a remount clears the whole connection surface today.
 * Smooth in-context swapping is multi-provider phase 2 — the controller
 * already rewrites `?daemon=` in place, so this shows a short connecting
 * transition instead of a document flash. The boot token only applies to
 * the boot origin; any other host must authenticate through its own
 * per-origin token.
 *
 * 日本語
 * フォーカス中のホスト（接続先デーモン）に紐づく対話用プロバイダー（#13727）。フォーカス中ホストが
 * 切り替わったら key を変えて再マウントする。より安価な方法では旧ホストのセッション文脈が新ホストに
 * 漏れてしまい（古いワークスペース cwd により「workspace not found」が表示される）、現状では
 * 再マウントだけが接続まわりをまとめて消去できる。文脈を保ったままの滑らかな切替は複数プロバイダー対応の
 * フェーズ 2 で行う予定。コントローラーは既に `?daemon=` をその場で書き換えるので、ここでは
 * 画面全体のちらつきではなく短い「接続中」の遷移が表示される。起動時トークンは起動時のオリジンにだけ
 * 適用され、それ以外のホストはオリジンごとの自分のトークンで認証しなければならない。
 * 【補足】React では要素の key が変わると、そのコンポーネント以下を破棄して作り直す（状態も全消去）。
 */
function FocusedDaemonWorkspaceProvider({
  bootToken,
  children,
}: {
  bootToken?: string;
  children: React.ReactNode;
}) {
  useFanoutUrlSync();
  const { activeOrigin, activeToken } = useDaemonTarget();
  const bootOrigin = DAEMON_BASE_URL || window.location.origin;
  return (
    <DaemonWorkspaceProvider
      key={activeOrigin}
      baseUrl={activeOrigin}
      token={
        activeToken ?? (activeOrigin === bootOrigin ? bootToken : undefined)
      }
    >
      {children}
    </DaemonWorkspaceProvider>
  );
}

// 【補足】スタンドアロン版のルートコンポーネント。テーマ・言語・ブランドの状態を管理し、
// エラー境界・通知・各種 Context Provider・接続先管理を重ねたうえで WorkspaceSessionProvider
// （内部で App を描画）に、スタンドアロン用の UI 構成（サイドバー・ヘッダー・右パネル等の項目）を渡す。
// 認証後に StandaloneAuth から token を受け取って描画される（main() 参照）。
export function StandaloneApp({
  daemonToken,
  managedAgentProvider: providedManagedAgentProvider,
}: {
  daemonToken?: string;
  managedAgentProvider?: ManagedAgentProvider;
}) {
  const macosOverlayTitlebar = hasMacOSOverlayTitlebar();
  // The entry's own opinion — an explicit URL param or a stored in-app
  // choice. Passed down as the `theme`/`language` host props; `undefined`
  // lets App resolve the daemon's effective settings instead (#11955).
  // （エントリー自身の意見＝明示的な URL パラメーターか保存済みのアプリ内選択。ホスト props の
  // `theme`/`language` として下に渡す。`undefined` ならデーモンの実効設定を App に解決させる）
  const [theme, setTheme] = useState<WebShellTheme | undefined>(() =>
    getInitialTheme(),
  );
  const [language, setLanguage] = useState<WebShellLanguage | undefined>(() =>
    getInitialLanguage(),
  );
  // What document chrome (html class, theme-color, notifications, error
  // copy) should render with: the entry's own opinion when it has one, else
  // the value App resolved from settings and reports through
  // onThemeResolved/onLanguageResolved. Kept out of the props so a
  // settings-derived value never latches as a host override.
  // （文書まわりの見た目（html のクラス、theme-color、通知、エラー文言）に使う値。エントリー自身の
  // 意見があればそれを、無ければ App が設定から解決して onThemeResolved/onLanguageResolved で報告した値を使う。
  // props とは分けて持つことで、設定由来の値がホストによる上書き指定として固定されてしまうのを防ぐ）
  const [documentTheme, setDocumentTheme] = useState<WebShellTheme>(
    () => theme ?? WebShellThemeId.Dark,
  );
  const [documentLanguage, setDocumentLanguage] = useState<WebShellLanguage>(
    () => language ?? normalizeLanguage(navigator.language),
  );
  const [navigationBasePath] = useState(() =>
    inferStandaloneBasePath(window.location.pathname),
  );
  const [developmentManagedAgentProvider] = useState(() =>
    providedManagedAgentProvider
      ? undefined
      : getDevelopmentManagedAgentProvider(),
  );
  const managedAgentProvider =
    providedManagedAgentProvider ?? developmentManagedAgentProvider;
  // One-shot ?theme=/?language=/?lang= params are consumed by the useState
  // initializers above; strip them once mounted so a bookmarked URL cannot
  // keep overriding stored preferences on later loads. (The reload retry
  // re-adds the live values, which the next boot consumes and strips again.)
  // （一度きりの ?theme=/?language=/?lang= パラメーターは上の useState 初期化で消費済みなので、
  // マウント後に URL から取り除く。ブックマークした URL が以後の読み込みで保存済みの設定を上書きし続け
  // ないようにするため。（再読み込みによるリトライでは現在値を付け直し、次の起動がそれを消費して再び取り除く））
  useEffect(() => {
    const url = new URL(window.location.href);
    const before = url.search;
    url.searchParams.delete('theme');
    url.searchParams.delete('language');
    url.searchParams.delete('lang');
    if (url.search !== before) {
      window.history.replaceState(window.history.state, '', url);
    }
  }, []);
  // Keep the <html> theme class and <meta name="theme-color"> in sync with
  // the effective theme so mobile status bars / overscroll backgrounds stay
  // consistent when the user toggles or when ?theme= lands via URL. While
  // settings have not resolved yet, retain index.html's pre-paint default.
  // （<html> のテーマ用クラスと <meta name="theme-color"> を実効テーマに同期させる。ユーザーが切り替えた
  // ときや ?theme= で指定されたときも、モバイルのステータスバーやオーバースクロール時の背景色が
  // 揃うようにするため。設定がまだ解決していない間は、index.html の描画前の既定値を保つ）
  useEffect(() => {
    const root = document.documentElement;
    root.classList.remove('theme-dark', 'theme-light', 'dark');
    root.classList.add(`theme-${documentTheme}`);
    root.classList.toggle('dark', documentTheme === WebShellThemeId.Dark);
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) {
      meta.setAttribute(
        'content',
        documentTheme === 'light' ? '#ffffff' : '#0d0d0d',
      );
    }
  }, [documentTheme]);
  // A user's in-app choice becomes the entry's own opinion: it overrides
  // settings on later loads and is persisted for the pre-paint script.
  // （ユーザーのアプリ内での選択はエントリー自身の意見になる。以後の読み込みでは設定より優先され、
  // 描画前スクリプトのために localStorage にも保存される）
  const handleThemeChange = useCallback((nextTheme: WebShellTheme) => {
    setTheme(nextTheme);
    setDocumentTheme(nextTheme);
    storeTheme(nextTheme);
  }, []);
  const handleLanguageChange = useCallback((nextLanguage: WebShellLanguage) => {
    setLanguage(nextLanguage);
    setDocumentLanguage(nextLanguage);
    storeLanguage(nextLanguage);
  }, []);
  // A settings-derived value only steers document chrome — it must not
  // become the entry's opinion (no prop, no localStorage), or the next
  // settings.json edit would be shadowed by the stale copy.
  // （設定由来の値は文書の見た目にだけ使い、エントリーの意見にはしない（props にも localStorage にも
  // 入れない）。そうしないと、次に settings.json を編集しても古いコピーに覆い隠されてしまう）
  const handleThemeResolved = useCallback((nextTheme: WebShellTheme) => {
    setDocumentTheme(nextTheme);
  }, []);
  const handleLanguageResolved = useCallback(
    (nextLanguage: WebShellLanguage) => {
      setDocumentLanguage(nextLanguage);
    },
    [],
  );
  const handleBrandResolved = useCallback((brand: WebShellResolvedBrand) => {
    applyBrandToDocument(brand);
  }, []);

  return (
    <ErrorBoundary
      label="web-shell-root"
      fallback={(error, reset) => {
        // A reload rebuilds the module graph — the only recovery for a crash
        // rooted in page-level module state (e.g. a duplicated context module
        // in dev). Reload is only safe when it cannot strand a credential:
        // either no token was resolved at boot (tokenless trusted loopback —
        // nothing to strand; reads the prop, never getDaemonToken(), whose
        // in-memory cache always reports a token after boot), or a token
        // survives in the URL or per-tab storage. Otherwise fall back to an
        // in-place reset, which keeps the in-memory token.
        //
        // 日本語
        // 再読み込みはモジュールグラフを作り直す。ページ単位のモジュール状態に起因するクラッシュ
        // （例: 開発時に Context モジュールが二重に読み込まれた）から回復する唯一の方法である。
        // ただし再読み込みは、認証情報を失わせない場合に限り安全。すなわち、起動時にトークンが
        // 解決されなかった（トークン不要の信頼済みループバック接続で、失うものが無い。判定は prop を読み、
        // getDaemonToken() は使わない。そのメモリ内キャッシュは起動後は常にトークンありと報告するため）か、
        // トークンが URL かタブ単位のストレージに残っている場合。それ以外は、メモリ内のトークンを
        // 保ったままのその場リセットにフォールバックする。
        const canReload = !daemonToken || hasReloadSurvivableDaemonToken();
        return (
          <RootErrorFallback
            error={error}
            onRetry={() => {
              if (!canReload) {
                reset();
                return;
              }
              // Session switches strip the one-shot theme/language params
              // from the URL; carry the live values so the reloaded page
              // comes back as the user had it. Only the entry's own opinion
              // is carried — a settings-derived value is left out so the
              // reloaded page keeps following settings.json.
              // （セッション切替で一度きりの theme/language パラメーターは URL から消えているので、
              // 現在値を付け直し、再読み込み後もユーザーの状態のまま戻るようにする。付けるのは
              // エントリー自身の意見だけで、設定由来の値は含めない。再読み込み後も settings.json に
              // 従い続けるようにするため）
              const url = new URL(window.location.href);
              if (theme !== undefined) url.searchParams.set('theme', theme);
              if (language !== undefined)
                url.searchParams.set('language', language);
              window.history.replaceState(window.history.state, '', url);
              window.location.reload();
            }}
            retryMode={canReload ? 'reload' : 'reset'}
            language={documentLanguage}
          />
        );
      }}
    >
      {macosOverlayTitlebar && (
        <div
          className="qwen-code-macos-titlebar-drag-region"
          data-tauri-drag-region=""
          aria-hidden="true"
        />
      )}
      <BrowserTurnNotifications
        language={documentLanguage}
        options={{ defaultEnabled: true }}
      >
        <StandaloneContext.Provider value={true}>
          <WorkspaceHostsEnabled.Provider value={true}>
            <DaemonTargetProvider>
              <FocusedDaemonWorkspaceProvider bootToken={daemonToken}>
                <WorkspaceSessionProvider
                  urlNavigation={{ basePath: navigationBasePath }}
                  chromeTheme={documentTheme}
                  chromeLanguage={documentLanguage}
                  webShellProps={{
                    theme,
                    onThemeChange: handleThemeChange,
                    onThemeResolved: handleThemeResolved,
                    language,
                    onLanguageChange: handleLanguageChange,
                    onLanguageResolved: handleLanguageResolved,
                    onBrandResolved: handleBrandResolved,
                    managedAgentProvider,
                    sidebar: {
                      enabled: true,
                      showLive: true,
                      // Built from the sidebar's own defaults so a new entry
                      // (e.g. Agents) cannot silently drop out of the standalone
                      // shell.
                      // （サイドバー自身の既定値から組み立てるので、新しい項目（例: Agents）が
                      // スタンドアロン版から黙って抜け落ちることがない）
                      primaryNav: {
                        items: DEFAULT_PRIMARY_NAV_ITEMS,
                      },
                      footer: {
                        items: isDesktopShell()
                          ? DESKTOP_DEFAULT_FOOTER_ITEMS
                          : DEFAULT_FOOTER_ITEMS,
                      },
                    },
                    showToolCalls: true,
                    className: macosOverlayTitlebar
                      ? MACOS_TITLEBAR_CLASS
                      : undefined,
                    header: {
                      showMobileAccess: true,
                      items: [
                        'title',
                        'environment',
                        'rightPanel',
                        'scheduledTasks',
                        'artifacts',
                        'tokenUsage',
                        'contextUsage',
                      ],
                    },
                    rightPanel: {
                      // Every WebShellRightPanelItem, so a newly added entry
                      // is not silently unreachable in the standalone shell
                      // (main.test.tsx pins the completeness of this list).
                      // （WebShellRightPanelItem をすべて並べる。新しく追加された項目がスタンドアロン版で
                      // 黙って到達不能にならないように（このリストが網羅的であることは main.test.tsx が固定している））
                      items: [
                        'files',
                        'review',
                        'sideTask',
                        'terminal',
                        'webPreview',
                        'trajectory',
                        'changeOverview',
                      ],
                    },
                    environmentPanel: {
                      items: [
                        'environment',
                        'sources',
                        'subagents',
                        'backgroundTasks',
                        'scheduledTasks',
                        'attachments',
                        'artifacts',
                      ],
                    },
                    compactThinking: true,
                    markdownTableMode: 'advanced',
                    composerToolbarAdditionalActions:
                      STANDALONE_COMPOSER_TOOLBAR_ADDITIONS,
                  }}
                />
              </FocusedDaemonWorkspaceProvider>
            </DaemonTargetProvider>
          </WorkspaceHostsEnabled.Provider>
        </StandaloneContext.Provider>
      </BrowserTurnNotifications>
    </ErrorBoundary>
  );
}

// 【補足】起動処理。手順:
// 1. Managed 版なら ?daemon= / ?fanout= を URL から除去（Managed 版では使わない）
// 2. 接続先 URL を決め、保存済みトークンを読む。URL 上のトークンは履歴に残さないよう除去
// 3. ネイティブ側が非対応 WebView と判定済みなら、React を起動せずに終了
// 4. 言語ファイルの読み込みを開始（非同期）し、並行してペアリングコード交換 →
//    保存済みトークン → 親ウィンドウからのトークン受信、の順でトークンを得る
// 5. 起動待ちの間に index.html が出した「読み込み失敗」パネルがあれば取り除き、React ツリーを描画
async function main() {
  if (MANAGED_APP) {
    const url = new URL(window.location.href);
    url.searchParams.delete('daemon');
    url.searchParams.delete('fanout');
    window.history.replaceState(window.history.state, '', url);
  }
  const baseUrl = DAEMON_BASE_URL || window.location.origin;
  const storedToken = INVALID_DAEMON_TARGET
    ? undefined
    : getDaemonToken(baseUrl);
  if (INVALID_DAEMON_TARGET) {
    // Keep a fragment token for recovery, but never leave a server-visible
    // query token in the address bar or history.
    // （回復用にフラグメント（#）のトークンは残すが、サーバーに見えるクエリ（?token=）のトークンは
    // アドレスバーにも履歴にも決して残さない）
    // 【補足】# 以降はサーバーへ送信されないが、? のクエリはアクセスログ等に残りうるため。
    const url = new URL(window.location.href);
    if (url.searchParams.has('token')) {
      url.searchParams.delete('token');
      window.history.replaceState(window.history.state, '', url);
    }
  } else {
    removeDaemonTokenFromUrl();
  }
  // The native bootstrap may declare the WebView unsupported. Scrub a URL
  // token first, but leave its update message in place instead of mounting
  // React or waiting for the daemon-token handshake.
  // （ネイティブ側の起動処理が WebView を非対応と宣言することがある。その場合も先に URL のトークンは
  // 消去するが、表示されている更新案内メッセージはそのまま残し、React のマウントやデーモントークンの
  // ハンドシェイク待ちは行わない）
  if (
    document.documentElement.hasAttribute('data-web-shell-unsupported-browser')
  )
    return;
  const bootLanguage =
    getInitialLanguage() ?? normalizeLanguage(navigator.language);
  // 【補足】言語辞書の読み込み Promise をすぐには await せず、トークン取得と並行させて起動を速くする。
  const localeReady = loadLanguage(bootLanguage);
  const pairing = MANAGED_APP
    ? undefined
    : await exchangePairingCode(INVALID_DAEMON_TARGET ? '' : baseUrl);
  const daemonToken =
    pairing?.token ??
    storedToken ??
    (!INVALID_DAEMON_TARGET && baseUrl === window.location.origin
      ? await waitForDaemonTokenMessage()
      : undefined);
  if (localeReady) await localeReady;

  const container = document.getElementById('root');
  // Boot can outlast the watchdog's grace period (a slow daemon, a token
  // handshake that only completes after a restart settles), in which case
  // index.html's fallback panel is already in #root. React appends to the
  // container rather than replacing it, so drop the panel here — otherwise
  // the recovered app renders below a full-viewport "failed to load" screen.
  // （起動処理がウォッチドッグの猶予時間を超えることがある（デーモンが遅い、トークンのハンドシェイクが
  // 再起動の落ち着いた後にしか完了しない等）。その場合 index.html のフォールバックパネルが既に #root に
  // 入っている。React はコンテナの中身を置き換えずに追加するので、ここでパネルを取り除く。
  // そうしないと、回復したアプリが画面全体の「読み込み失敗」画面の下に描画されてしまう）
  container?.querySelector('[data-boot-fallback]')?.remove();

  // 【補足】StandaloneAuth は認証ゲート。有効なトークンが確定するまでログイン/接続確認画面を出し、
  // 確定したら children 関数に token を渡してアプリ本体を描画する。
  // React.StrictMode は開発時に副作用の二重実行等で問題を検出する仕組み（本番では影響なし）。
  // StandaloneAuth の language prop にある英語コメントの訳: 認証ゲートは設定に到達できる前に描画されるため
  // ブラウザのロケール由来の既定値を使い続ける。アプリ本体には「意見なし」（undefined）を渡し、
  // デーモンの設定を優先させる。
  ReactDOM.createRoot(container!).render(
    <React.StrictMode>
      <StandaloneAuth
        baseUrl={baseUrl}
        initialToken={daemonToken}
        pairingFailed={Boolean(pairing?.failed)}
        // The auth gate renders before settings are reachable, so it keeps
        // the browser-locale default; the app itself now receives "no
        // opinion" (undefined) and lets the daemon's settings win.
        // （訳は render 呼び出しの上の【補足】を参照）
        language={bootLanguage}
        initialAddress={REQUESTED_DAEMON_TARGET || baseUrl}
        theme={getInitialTheme()}
        invalidTarget={INVALID_DAEMON_TARGET}
        unconfirmedTarget={UNCONFIRMED_DAEMON_TARGET}
      >
        {(token) =>
          MANAGED_APP ? (
            <ManagedStandaloneApp daemonToken={token} language={bootLanguage}>
              {(managedAgentProvider) => (
                <StandaloneApp
                  daemonToken={token}
                  managedAgentProvider={managedAgentProvider}
                />
              )}
            </ManagedStandaloneApp>
          ) : (
            <StandaloneApp daemonToken={token} />
          )
        }
      </StandaloneAuth>
    </React.StrictMode>,
  );
}

void main();

// Deferred to `load` so registration does not compete with the initial module
// graph. The helper also guards secure-context and service-worker support.
// （初期のモジュールグラフ読み込みと競合しないよう、`load` イベントまで遅らせる。補助関数は
// セキュアコンテキストや Service Worker 対応の有無も確認する）
scheduleServiceWorkerRegistration({ production: import.meta.env.PROD });
