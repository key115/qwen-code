// 【補足】このファイルの役割: 「Managed 専用」Web Shell の公開エントリコンポーネント <ManagedAgentWebShell>。
// 通常の Web Shell（App.tsx）と違い、ローカル daemon の workspace/session コンテキストを作らず、
// Java 製 managed-agent-server（createJavaManagedAgentProvider）経由でセッション一覧・会話を表示する。
// 埋め込み先のホストアプリ（社内ポータル等）から React コンポーネントとして使われるほか、
// ManagedStandaloneApp.tsx の ManagedGatewaySurface からも使われる。
// 主な責務:
//   1. Provider（バックエンド通信オブジェクト）の生成と、不要な再生成の抑止
//   2. 選択中セッションの管理（ホスト制御 controlled / 内部管理 uncontrolled の両対応）
//   3. ホスト側 DOM（サイドバー等）へのナビゲーションの portal 描画と、テーマ CSS 変数の同期
import './styles/globals.css';
import shellStyles from './App.module.css';
import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type CSSProperties,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { BrandProvider, type WebShellBrand } from './brandContext';
import { ErrorBoundary } from './components/ErrorBoundary';
import type { ManagedArchivedSessionsStatus } from './components/managed/ManagedArchivedSessions';
import { ManagedSessionsPage } from './components/managed/ManagedSessionsPage';
import {
  createJavaManagedAgentProvider,
  type JavaManagedAgentProviderOptions,
} from './components/managed/java-managed-agent-provider';
import type { ManagedAgentProvider } from './components/managed/managed-agent-provider';
import { RootErrorFallback } from './components/RootErrorFallback';
import { WindowToastHost } from './components/ToastHost';
import { WebShellCustomizationProvider } from './customization';
import { I18nProvider, normalizeLanguage, type WebShellLanguage } from './i18n';
import { WebShellPortalRootContext } from './portalRoot';
import {
  ThemeProvider,
  WebShellThemeId,
  type WebShellTheme,
} from './themeContext';
import {
  ArrowKeyHistoryProvider,
  CompactModeContext,
  TodoContextsProvider,
} from './WebShellContexts';

/**
 * 会话列表 portal 到宿主导航槽位所需的 props，直接从 ManagedSessionsPage 的
 * props 推导，避免在入口层维护第二份类型。
 *
 * 日本語
 * セッション一覧をホストのナビゲーション用スロットへ portal 描画するのに必要な props。
 * ManagedSessionsPage の props から直接導出し、入口側で型を二重管理しないようにしている。
 * 【補足】Pick<T, K> は型 T から指定プロパティだけを抜き出すユーティリティ型。
 * ComponentProps<typeof X> はコンポーネント X の props 型を取り出す。
 */
type ManagedSessionsNavigationProps = Pick<
  ComponentProps<typeof ManagedSessionsPage>,
  | 'navigationTarget'
  | 'archivedNavigationTarget'
  | 'onArchivedSessionsStatusChange'
  | 'navigationActive'
  | 'navigationSearch'
>;

/**
 * 宿主插槽在 shell 容器之外，编译后的 CSS 只匹配 shell/portal 作用域，
 * 因此每个插槽都套一层带 portal 作用域标记的容器，主题变量由 shell 根同步。
 *
 * 日本語
 * ホストのスロット要素は shell コンテナの外にあり、ビルド後の CSS は shell/portal のスコープにしか
 * マッチしない。そのため各スロットを portal スコープ用のマーカー属性付きコンテナで包み、
 * テーマの CSS 変数は shell のルート要素から同期する。
 * 【補足】createPortal は React ツリー上の位置はそのままに、実際の DOM だけ別の場所（target）へ描画する仕組み。
 */
function HostNavigationSlot({
  target,
  slotRef,
  children,
}: {
  target: HTMLElement;
  slotRef: (element: HTMLDivElement | null) => void;
  children: ReactNode;
}) {
  return createPortal(
    // display:contents keeps the portal-scope/theme wrapper in the DOM (so the
    // scope attributes and synced variables still apply) without generating a
    // box: otherwise this wrapper becomes the host sidebar's flex item and its
    // default min-height:auto blocks the nav's overflow-y-auto from scrolling.
    // display:contents にすると、portal スコープ/テーマ用のラッパーを DOM に残しつつ
    // （スコープ属性や同期した CSS 変数は効いたまま）、レイアウト上のボックスは生成しない。
    // そうしないとこのラッパーがホストのサイドバーの flex アイテムになり、既定の min-height:auto のせいで
    // ナビゲーションの overflow-y-auto がスクロールしなくなる。
    <div
      ref={slotRef}
      data-web-shell-portal-root
      data-web-shell-shadcn
      style={{ display: 'contents' }}
    >
      {children}
    </div>,
    target,
  );
}

/** Change productScope with tenant/actor identity so saved selections and output caches are discarded. （テナントや操作ユーザーが変わったら productScope も変えること。そうすると保存済みの選択や出力キャッシュが破棄される） */
export interface ManagedAgentWebShellProps
  extends Omit<JavaManagedAgentProviderOptions, 'baseUrl'>,
    ManagedSessionsNavigationProps {
  managedAgentProvider?: ManagedAgentProvider;
  /**
   * Backend base URL for the built-in Java provider. Required unless
   * `managedAgentProvider` is supplied; a missing value fails loudly instead
   * of resolving requests against `<origin>/undefined`.
   *
   * 日本語
   * 組み込みの Java Provider が使うバックエンドのベース URL。`managedAgentProvider` を渡さない場合は必須。
   * 未指定なら `<origin>/undefined` へリクエストしてしまうのではなく、はっきりエラーにする。
   */
  baseUrl?: string;
  /** Only open the existing Session explicitly selected by the host. （ホストが明示的に選んだ既存セッションだけを開く） */
  hostSessionOnly?: boolean;
  /** Turn off Up/Down prompt recall for this shell, regardless of the browser preference. （ブラウザ側の設定に関係なく、この shell で ↑/↓ キーによる入力履歴呼び出しを無効にする） */
  disableArrowKeyHistory?: boolean;
  sessionId?: string;
  onSessionChange?: (sessionId: string | undefined) => void;
  language?: WebShellLanguage;
  theme?: WebShellTheme;
  brand?: WebShellBrand;
  className?: string;
  style?: CSSProperties;
}

// 【補足】ErrorBoundary に渡すフォールバック描画関数を作る。reset を「再試行」ボタンに結び付ける。
function shellErrorFallback(language: WebShellLanguage) {
  return function ShellErrorFallback(error: Error, reset: () => void) {
    return (
      <RootErrorFallback error={error} onRetry={reset} language={language} />
    );
  };
}

/**
 * Managed-only 产品入口，不创建 daemon workspace/session context。
 *
 * The provider (and its `baseUrl` guard) resolves one level below this
 * boundary: an error boundary cannot catch a throw from the component that
 * renders it, and a host mounting before its config resolves would otherwise
 * get a blank container instead of the shell's own fallback.
 *
 * 日本語
 * Managed 専用の製品エントリ。daemon の workspace/session コンテキストは作らない。
 *
 * Provider（とその `baseUrl` チェック）は、この境界（ErrorBoundary）より 1 段下で解決する。
 * ErrorBoundary は「自分を描画しているコンポーネント自身」が投げた例外は捕まえられないため、
 * ここで解決すると、設定が確定する前にマウントしたホストには shell のフォールバック画面ではなく
 * 空のコンテナが表示されてしまう。
 * 【補足】そのため baseUrl 未指定時の throw は ManagedAgentWebShellRoot の useMemo 内で行っている。
 * resetKeys の値が変わると ErrorBoundary はエラー状態を自動解除する（設定が直ったら復帰できる）。
 */
export function ManagedAgentWebShell(props: ManagedAgentWebShellProps) {
  return (
    <ErrorBoundary
      label="managed-agent-web-shell-config"
      resetKeys={[props.baseUrl, props.managedAgentProvider]}
      fallback={shellErrorFallback(normalizeLanguage(props.language))}
    >
      <ArrowKeyHistoryProvider disabledByHost={props.disableArrowKeyHistory}>
        <ManagedAgentWebShellRoot {...props} />
      </ArrowKeyHistoryProvider>
    </ErrorBoundary>
  );
}

function ManagedAgentWebShellRoot(props: ManagedAgentWebShellProps) {
  const {
    sessionId,
    managedAgentProvider,
    hostSessionOnly = false,
    onSessionChange,
    language,
    theme = WebShellThemeId.Dark,
    brand = {},
    className,
    style,
    baseUrl,
    credentials,
    fetch: fetchImpl,
    getHeaders,
    agentId,
    productScope,
    enableWorkspaceBinding,
    modelPresets,
    saveArtifact,
    navigationTarget,
    archivedNavigationTarget,
    onArchivedSessionsStatusChange,
    navigationActive,
    navigationSearch,
  } = props;
  const resolvedLanguage = normalizeLanguage(language);
  // Function props may be inline closures: route them through a ref so the
  // provider (and its caches, fetches and SSE) is rebuilt only when a real
  // connection input changes, not on every parent render. Assigned in a
  // layout effect: a render React discards (a suspended or interrupted
  // transition) must not repoint the committed tree's callbacks, and a
  // passive effect would come too late — the layout phase of a commit
  // finishes before any passive effect, so a child effect of that same
  // commit still reads the fresh callbacks.
  //
  // 日本語
  // 関数 props はインラインのクロージャ（毎レンダーで別物になる）かもしれないので、ref 経由で参照する。
  // こうすることで Provider（とそのキャッシュ・fetch・SSE 接続）は、本当に接続に関わる入力が変わったときだけ
  // 作り直され、親が再レンダーするたびに作り直されることはない。ref への代入は layout effect で行う。
  // React が破棄するレンダー（サスペンドや中断された transition）で、確定済みツリーのコールバックを
  // 差し替えてはならないため（＝レンダー中に代入しない）。また passive effect（useEffect）では遅すぎる。
  // コミットの layout フェーズはどの passive effect よりも先に終わるので、同じコミットの子の effect も
  // 新しいコールバックを読める。
  // 【補足】onArchivedSessionsStatusChange は handleArchivedStatusChange（同一性が固定された関数）で包んで
  // 子に渡し、実際の呼び先は archivedStatusRef から引く。lastArchivedStatusRef は直近に通知された状態。
  const archivedStatusRef = useRef(onArchivedSessionsStatusChange);
  const stableArchivedCallbackRef = useRef(onArchivedSessionsStatusChange);
  const lastArchivedStatusRef = useRef<
    ManagedArchivedSessionsStatus | undefined
  >(undefined);
  const handleArchivedStatusChange = useRef<
    NonNullable<
      ManagedSessionsNavigationProps['onArchivedSessionsStatusChange']
    >
  >((status) => {
    lastArchivedStatusRef.current = status;
    archivedStatusRef.current?.(status);
  });
  const callbacksRef = useRef({ fetchImpl, getHeaders, saveArtifact });
  useLayoutEffect(() => {
    callbacksRef.current = { fetchImpl, getHeaders, saveArtifact };
    const previous = archivedStatusRef.current;
    const changed = previous !== onArchivedSessionsStatusChange;
    // The child's reporting effect keys on the forwarded identity, which is
    // frozen, so a swapped handler would never see the already-current
    // status. Re-emit it — but only when the replaced callback was stable
    // (the initial one, or one that survived an unchanged commit). Inline
    // closures change identity every render and never qualify, so this
    // cannot rebuild the unbounded render loop the frozen identity prevents.
    //
    // 日本語
    // 子の通知用 effect は、転送された（固定された）関数の同一性をキーにしているため、ホストがハンドラーを
    // 差し替えても、新しいハンドラーには「既に確定している現在の状態」が届かない。そこで現在の状態を
    // 再送する。ただし差し替え前のコールバックが安定していた場合（初回のもの、または変更なしのコミットを
    // 生き延びたもの）に限る。インラインのクロージャは毎レンダー同一性が変わるので対象にならず、
    // 固定化によって防いでいる「無限レンダーループ」を再発させることはない。
    if (
      changed &&
      previous !== undefined &&
      previous === stableArchivedCallbackRef.current &&
      onArchivedSessionsStatusChange &&
      lastArchivedStatusRef.current
    ) {
      onArchivedSessionsStatusChange(lastArchivedStatusRef.current);
    }
    if (!changed) stableArchivedCallbackRef.current = previous;
    archivedStatusRef.current = onArchivedSessionsStatusChange;
  });
  const hasFetch = fetchImpl !== undefined;
  const hasGetHeaders = getHeaders !== undefined;
  const hasSaveArtifact = saveArtifact !== undefined;
  // 【補足】Provider の生成。依存配列には「関数があるかないか（hasFetch 等）」だけを入れ、関数本体は
  // callbacksRef 経由で毎回最新を呼ぶ。これでインライン関数の再生成では Provider が作り直されない。
  const provider = useMemo(() => {
    if (managedAgentProvider) return managedAgentProvider;
    // `''` is a supported same-origin base (`new URL('', origin)` resolves to
    // the page origin), so only a missing prop is a configuration error. A
    // plain-JS host can hand over `null` for an unresolved config value, which
    // would otherwise resolve every request against `<origin>/null`.
    // `''` は同一オリジンを表す有効なベース（`new URL('', origin)` はページのオリジンになる）なので、
    // 設定エラーとするのは prop が無い場合だけ。素の JS のホストは未確定の設定値として `null` を渡すことがあり、
    // そのままだと全リクエストが `<origin>/null` 宛てになってしまう。
    // 【補足】`== null` は null と undefined の両方に一致する（`===` との違いに注意）。
    if (baseUrl == null)
      throw new Error(
        'ManagedAgentWebShell requires `baseUrl` when no `managedAgentProvider` is supplied.',
      );
    return createJavaManagedAgentProvider({
      baseUrl,
      credentials,
      fetch: !hasFetch
        ? undefined
        : (...args) => (callbacksRef.current.fetchImpl ?? fetch)(...args),
      getHeaders: !hasGetHeaders
        ? undefined
        : () => callbacksRef.current.getHeaders?.() ?? {},
      agentId,
      productScope,
      enableWorkspaceBinding,
      modelPresets,
      saveArtifact: !hasSaveArtifact
        ? undefined
        : (artifact, options) =>
            callbacksRef.current.saveArtifact?.(artifact, options) ??
            Promise.resolve(),
    });
  }, [
    managedAgentProvider,
    baseUrl,
    credentials,
    agentId,
    productScope,
    enableWorkspaceBinding,
    modelPresets,
    hasFetch,
    hasGetHeaders,
    hasSaveArtifact,
  ]);
  const [selection, setSelection] = useState(() => ({
    storageKey: provider.storageKey,
    hostSessionOnly,
    externalSessionId: sessionId,
    selectedSessionId: sessionId,
  }));
  // With both sessionId and onSessionChange the host owns the selection:
  // onSelectSession suppresses the internal write, but the echoed value
  // still passes through the same state machine — otherwise a host can never
  // return to "no selection" and a scope switch forwards the carried-over id.
  // sessionId と onSessionChange の両方が渡されたら、選択はホストが所有する（controlled）。
  // onSelectSession は内部 state への書き込みを抑止するが、ホストから返ってきた（echo された）値は
  // 同じ状態遷移を通す。そうしないとホストは「未選択」に戻せず、スコープ切替時に前の ID が引き継がれてしまう。
  // 【補足】selection state には「前回見た storageKey・hostSessionOnly・外部 sessionId」も保存し、
  // 下の if でそれらとの差分から props の変化を検出している。
  const controlled =
    hostSessionOnly ||
    (sessionId !== undefined && onSessionChange !== undefined);
  let selectedSessionId: string | undefined;
  if (
    selection.storageKey !== provider.storageKey ||
    selection.hostSessionOnly !== hostSessionOnly ||
    selection.externalSessionId !== sessionId
  ) {
    // Adjust during render (React's adjusting-state-when-props-change
    // pattern): an external switch is visible on this commit — an effect
    // would paint one stale frame first. Only an id carried over from the
    // previous identity is dropped, never an explicit new selection.
    // レンダー中に state を調整する（React 公式の「props 変化時に state を調整する」パターン）。
    // 外部からの切替をこのコミットで即反映するため。effect で行うと古い状態の画面が 1 フレーム描画されてしまう。
    // 破棄するのは「前の識別子（storageKey）から持ち越された ID」だけで、明示的な新しい選択は捨てない。
    selectedSessionId =
      selection.storageKey !== provider.storageKey &&
      sessionId === selection.externalSessionId
        ? undefined
        : sessionId;
    setSelection({
      storageKey: provider.storageKey,
      hostSessionOnly,
      externalSessionId: sessionId,
      selectedSessionId,
    });
  } else {
    selectedSessionId = selection.selectedSessionId;
  }
  const [portalRoot, setPortalRoot] = useState<HTMLDivElement | null>(null);
  const shellRootRef = useRef<HTMLDivElement | null>(null);
  // Stable, or React detaches the inline callback with null in every commit's
  // mutation phase and `syncSlot` below sees no root.
  // 安定した（useCallback の）関数にしておく必要がある。インライン関数だと React は毎コミットの
  // mutation フェーズで古い ref コールバックを null で呼んで外すため、下の `syncSlot` がルートを見失う。
  const setShellRoot = useCallback((element: HTMLDivElement | null) => {
    shellRootRef.current = element;
    setPortalRoot(element);
  }, []);
  // A wrapper can mount in a commit where none of the sync effect's deps
  // changed (the provider arrives later, hostSessionOnly flips, the provider
  // identity remounts the page), so the ref callback themes the element it
  // just saw instead of relying on the effect to notice the mount.
  // ラッパー（HostNavigationSlot）は、同期用 effect の依存がどれも変わらないコミットでマウントされることがある
  // （Provider が後から届く、hostSessionOnly が切り替わる、Provider の同一性変化でページが再マウントされる等）。
  // そのため effect がマウントに気付くのを当てにせず、ref コールバックがその場で受け取った要素にテーマを適用する。
  // 【補足】syncSlot の処理:
  //   1. shell ルートの計算済みスタイルから `--` で始まる CSS カスタムプロパティ（テーマ変数）を全部コピー
  //   2. dark クラスと lang 属性も合わせる
  //   3. 前回コピーしたがルートから消えた変数は削除（WeakMap slotTokenNames で前回分を記録）
  const slotTokenNames = useMemo(
    () => new WeakMap<HTMLElement, Set<string>>(),
    [],
  );
  const syncSlot = useCallback(
    (slot: HTMLElement) => {
      const root = shellRootRef.current;
      if (!root) return;
      const computed = getComputedStyle(root);
      slot.classList.toggle('dark', theme === WebShellThemeId.Dark);
      slot.lang = resolvedLanguage;
      const applied = slotTokenNames.get(slot) ?? new Set<string>();
      const current = new Set<string>();
      for (let index = 0; index < computed.length; index += 1) {
        const name = computed[index];
        if (!name.startsWith('--')) continue;
        current.add(name);
        slot.style.setProperty(name, computed.getPropertyValue(name));
      }
      // A token the root no longer defines must not stay pinned here: an
      // inline declaration on our own wrapper outranks the host's cascade,
      // so a withdrawn host token would otherwise outlive its source.
      // ルートがもう定義していない変数をここに残してはならない。自前ラッパーのインライン宣言は
      // ホストのカスケードより優先されるため、ホストが取り下げた変数が元より長生きしてしまう。
      for (const name of applied)
        if (!current.has(name)) slot.style.removeProperty(name);
      slotTokenNames.set(slot, current);
    },
    [theme, resolvedLanguage, slotTokenNames],
  );
  const registerHostSlot = useCallback(
    (element: HTMLDivElement | null) => {
      if (element) syncSlot(element);
    },
    [syncSlot],
  );
  // Our own wrappers are the only nodes carrying the portal-scope marker, so
  // the host slot's own chrome is never themed and a wrapper that outlives a
  // detach is picked up again instead of being dropped from a registry.
  // portal スコープのマーカーを持つのは自前のラッパーだけなので、ホストのスロット自体の装飾にはテーマが
  // 適用されない。また一度切り離されて生き残ったラッパーも、登録簿から漏れることなく再び拾われる。
  // 【補足】テーマ・style・portalRoot が変わるたびに、両スロット内のラッパーを DOM 検索して再同期する。
  const syncHostSlots = useCallback(() => {
    for (const target of [navigationTarget, archivedNavigationTarget]) {
      if (!target) continue;
      for (const slot of target.querySelectorAll<HTMLElement>(
        '[data-web-shell-portal-root]',
      ))
        syncSlot(slot);
    }
  }, [syncSlot, navigationTarget, archivedNavigationTarget]);
  useLayoutEffect(syncHostSlots, [syncHostSlots, style, portalRoot]);
  const emptyMap = useMemo(() => new Map(), []);

  // 【補足】下の JSX 内にある既存コメント（WindowToastHost の直前）の訳:
  // Managed 専用 shell には App のトースト状態が無いので、ここで window のトーストチャネルを受け持つ。
  // そうしないと入れ子のコントロールが requestToast で出した通知が黙って捨てられる。
  // scope 指定により、同じページに複数マウントされた shell が互いの通知を表示しないようにしている。
  // 【補足】Provider を何重にも入れ子にしているのは、通常の App と同じ Context（テーマ・ブランド・i18n・
  // portal ルート・カスタマイズ・TODO・コンパクト表示）を Managed 画面の子コンポーネントにも供給するため。
  return (
    <ErrorBoundary
      label="managed-agent-web-shell-root"
      resetKeys={[provider.storageKey, selectedSessionId]}
      fallback={shellErrorFallback(resolvedLanguage)}
    >
      <ThemeProvider value={theme}>
        <BrandProvider value={brand}>
          <I18nProvider language={resolvedLanguage}>
            <WebShellPortalRootContext.Provider value={portalRoot}>
              <WebShellCustomizationProvider value={{}}>
                <TodoContextsProvider timeline={emptyMap} details={emptyMap}>
                  <CompactModeContext.Provider value={false}>
                    <div
                      ref={setShellRoot}
                      className={`${shellStyles.app} ${shellStyles.managedHome} ${theme === WebShellThemeId.Dark ? `${shellStyles.themeDark} dark` : shellStyles.themeLight} ${className ?? ''}`}
                      style={style}
                      data-web-shell-root
                      data-web-shell-shadcn
                      lang={resolvedLanguage}
                    >
                      {provider && (
                        <ManagedSessionsPage
                          key={provider.storageKey}
                          renderNavigation={
                            navigationTarget
                              ? (navigation) => (
                                  <HostNavigationSlot
                                    target={navigationTarget}
                                    slotRef={registerHostSlot}
                                  >
                                    {navigation}
                                  </HostNavigationSlot>
                                )
                              : undefined
                          }
                          renderArchivedNavigation={(archived) =>
                            archivedNavigationTarget ? (
                              <HostNavigationSlot
                                target={archivedNavigationTarget}
                                slotRef={registerHostSlot}
                              >
                                {archived}
                              </HostNavigationSlot>
                            ) : null
                          }
                          sessionId={selectedSessionId}
                          onSelectSession={(next) => {
                            // A host without an echo channel still owns new
                            // selections, but a clear (delete/archive of the
                            // current session) must not evaporate with it.
                            // echo（値を返す）経路を持たないホストでも新しい選択はホストが所有するが、
                            // クリア（現在のセッションの削除/アーカイブ）まで一緒に消えてはならない。
                            // 【補足】uncontrolled、または onSessionChange 無しでのクリアだけ内部 state を更新する。
                            if (
                              !controlled ||
                              (next === undefined &&
                                onSessionChange === undefined)
                            )
                              setSelection((current) => ({
                                ...current,
                                selectedSessionId: next,
                              }));
                            onSessionChange?.(next);
                          }}
                          hostSessionOnly={hostSessionOnly}
                          managedAgentProvider={provider}
                          navigationTarget={navigationTarget}
                          archivedNavigationTarget={archivedNavigationTarget}
                          onArchivedSessionsStatusChange={
                            onArchivedSessionsStatusChange
                              ? handleArchivedStatusChange.current
                              : undefined
                          }
                          navigationActive={navigationActive}
                          navigationSearch={navigationSearch}
                        />
                      )}
                      {/* The managed-only shell has no App toast state; host
                          the window toast channel here so nested controls'
                          requestToast notices are not silently dropped. The
                          scope keeps co-mounted shells from showing each
                          other's notices. */}
                      <WindowToastHost scope={portalRoot} />
                    </div>
                  </CompactModeContext.Provider>
                </TodoContextsProvider>
              </WebShellCustomizationProvider>
            </WebShellPortalRootContext.Provider>
          </I18nProvider>
        </BrandProvider>
      </ThemeProvider>
    </ErrorBoundary>
  );
}
