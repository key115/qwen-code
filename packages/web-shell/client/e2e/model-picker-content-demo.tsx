import {
  StrictMode,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createRoot } from 'react-dom/client';
import { ChatEditor } from '../components/ChatEditor';
import { WebShellCustomizationProvider } from '../customization';
import { I18nProvider } from '../i18n';
import type {
  WebShellModelPickerContext,
  WebShellModelPickerItemContext,
  WebShellModelPickerMount,
  WebShellModelPickerOptions,
} from '../model-picker';
import { WebShellPortalRootContext } from '../portalRoot';
import { installWebShellShadowStyles } from '../shadowDom';
import { ThemeProvider, type WebShellTheme } from '../themeContext';
import '../styles/globals.css';
import '../styles/standalone.css';

// 【補足】このファイルの役割: モデル選択ピッカーに「ホスト独自コンテンツ」を差し込む機能
// （WebShellModelPickerOptions の mountHeader / displayContentByModelId）のデモ兼 E2E ハーネス。
// model-picker-content-demo.html から読み込まれ、web-shell.model-picker-content.spec.ts が使う。
// 左右 2 つの ChatEditor（別セッション扱い）を並べ、次を検証できるようにしている:
//   - マウント/更新/破棄の回数（#demo-stats に JSON で出力）が釣り合っているか（リーク検出）
//   - 各行に追加したバッジ・説明カード（オーバーレイ）のホバー/フォーカス/タッチ/Escape 挙動
//   - Shadow DOM 内のポータル（shadow=1）、テーマ切替、reasoning（推論強度）表示の切替
//   - ホストのマウント関数が辞退（undefined を返す）/例外を投げた場合に既定表示へ戻るか（failure=decline|throw）
// 主なクエリ: manyModels / tallHeader / touch=1 / failure / reasoning=1 / theme=light / shadow=1。

// 【補足】デモ用の架空モデル ID。gamma は「利用不可モデル」として別枠で渡す。
const params = new URLSearchParams(location.search);
const alpha = 'model-alpha(openai)';
const beta = 'model-beta(anthropic)';
const gamma = 'model-gamma(openai)';
const models = [
  { id: alpha, label: 'Example Alpha' },
  ...(params.has('manyModels')
    ? Array.from({ length: 12 }, (_, index) => ({
        id: `model-extra-${index}(openai)`,
        label: `Example Extra ${index + 1}`,
      }))
    : []),
  { id: beta, label: 'Example Beta' },
];
const unavailableModels = [
  {
    id: gamma,
    label: 'Example Gamma',
    tooltip: 'This model is unavailable in the current demo plan.',
  },
];
// 【補足】ホスト側マウント関数の呼び出し回数などを数える集計。spec が #demo-stats を読んで検証する。
const stats = {
  mounts: 0,
  updates: 0,
  disposes: 0,
  actions: 0,
  leftSelections: 0,
  rightSelections: 0,
};

function count(key: keyof typeof stats) {
  stats[key]++;
  document.getElementById('demo-stats')!.textContent = JSON.stringify(stats);
}

// 【補足】コンテキストのセッション ID から、左右どちらのコンポーザーかを判定する。
function pane(context: WebShellModelPickerContext) {
  return context.sessionId === 'demo-left' ? 'left' : 'right';
}

// 【補足】ピッカー上部のヘッダー領域に差し込むマウント関数。現在モデル・セッション等の
// コンテキストを data-* 属性に書き出し、update が正しい値で呼ばれるかを spec で確認できるようにする。
const mountHeader: WebShellModelPickerMount<WebShellModelPickerContext> = (
  container,
  initial,
) => {
  count('mounts');
  const text = container.ownerDocument.createElement('span');
  text.dataset.demoHeader = pane(initial);
  text.style.cssText = 'display:block;padding:8px;font-size:12px';
  if (params.has('tallHeader')) text.style.minHeight = '220px';
  container.append(text);
  const update = (context: WebShellModelPickerContext) => {
    text.textContent = `${pane(context)}: ${context.currentModelId ?? 'none'}`;
    text.dataset.currentModel = context.currentModelId;
    text.dataset.composerId = context.composerId;
    text.dataset.sessionId = context.sessionId;
    text.dataset.workspaceCwd = context.workspaceCwd;
    text.dataset.theme = context.theme;
  };
  update(initial);
  return {
    update(context) {
      count('updates');
      update(context);
    },
    dispose() {
      count('disposes');
      text.remove();
    },
  };
};

// 【補足】モデル 1 行ごとに差し込むマウント関数。行内にラベル・バッジ・料金倍率を描画し、
// 行要素（rowElement）にスクリーンリーダー用の説明（aria-describedby）を関連付ける。
// さらに overlayContainer に詳細カード（role=dialog）を置き、ホバー/フォーカスで表示する。
// context は update ごとに差し替わるため let で保持し、イベントハンドラーは常に最新を参照する。
const mountRow: WebShellModelPickerMount<WebShellModelPickerItemContext> = (
  container,
  initial,
) => {
  count('mounts');
  let context = initial;
  const document = container.ownerDocument;
  const content = document.createElement('span');
  content.dataset.demoModel = initial.model.id;
  content.style.cssText = 'display:flex;align-items:center;gap:10px;width:100%';
  const label = document.createElement('span');
  const badge = document.createElement('span');
  badge.textContent = 'Special rate';
  badge.style.cssText =
    'font-size:10px;border:1px solid currentColor;padding:2px';
  const rate = document.createElement('span');
  rate.textContent = '0.5×';
  rate.style.marginLeft = 'auto';
  const description = document.createElement('span');
  description.id = `${initial.sessionId}-${initial.model.id}-rate`;
  description.className = 'sr-only';
  description.textContent = 'Special rate of 0.5×.';
  initial.rowElement.setAttribute('aria-describedby', description.id);
  content.append(label, badge, rate, description);
  container.append(content);

  const card = document.createElement('div');
  card.dataset.demoOverlay = initial.model.id;
  card.dataset.demoPane = pane(initial);
  card.setAttribute('role', 'dialog');
  card.setAttribute('aria-label', `${initial.model.label} details`);
  card.hidden = true;
  card.style.cssText =
    'position:fixed;z-index:2000;max-width:240px;padding:12px;border:1px solid var(--border);border-radius:8px;background:var(--popover);color:var(--popover-foreground);box-shadow:0 4px 20px #0003';
  const explanation = document.createElement('p');
  explanation.textContent = 'Example pricing applies during the demo window.';
  const action = document.createElement('button');
  action.type = 'button';
  action.textContent = 'Read model details';
  action.style.cssText =
    'padding:6px;border:1px solid currentColor;border-radius:4px;cursor:pointer';
  action.addEventListener('click', () => count('actions'));
  card.append(explanation, action);
  initial.overlayContainer.append(card);

  // 【補足】カード表示・非表示の制御:
  //   show  : 行の位置（getBoundingClientRect）を基準に、画面内に収まるよう座標を決めて表示
  //   focus : 行にフォーカスが来たら表示（Escape 後のフォーカス戻し中は表示しない）
  //   leave : ポインター/フォーカスが行とカードの外へ出たら非表示（タッチ操作は除外）
  //   touch : touch=1 のときタッチのクリックで選択させずにカードを開く
  //   escape: Escape でカードを閉じて行へフォーカスを戻す
  let restoringFocus = false;
  const show = () => {
    const rect = context.rowElement.getBoundingClientRect();
    card.style.left = `${Math.max(8, Math.min(rect.right + 8, window.innerWidth - 264))}px`;
    card.style.top = `${Math.max(8, Math.min(rect.top, window.innerHeight - 160))}px`;
    card.hidden = false;
  };
  const focus = () => {
    if (restoringFocus) return;
    show();
  };
  const leave = (event: PointerEvent | FocusEvent) => {
    if (event instanceof PointerEvent && event.pointerType === 'touch') return;
    const next = event.relatedTarget;
    if (
      next instanceof Node &&
      (context.rowElement.contains(next) || card.contains(next))
    ) {
      return;
    }
    card.hidden = true;
  };
  const enter = (event: PointerEvent) => {
    if (event.pointerType !== 'touch') show();
  };
  const touch = (event: MouseEvent) => {
    if (
      params.get('touch') === '1' &&
      (event as PointerEvent).pointerType === 'touch'
    ) {
      event.preventDefault();
      show();
    }
  };
  const escape = (event: KeyboardEvent) => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    card.hidden = true;
    restoringFocus = true;
    context.rowElement.focus();
    restoringFocus = false;
  };
  initial.rowElement.addEventListener('pointerenter', enter);
  initial.rowElement.addEventListener('pointerleave', leave);
  initial.rowElement.addEventListener('focus', focus);
  initial.rowElement.addEventListener('blur', leave);
  initial.rowElement.addEventListener('click', touch);
  card.addEventListener('pointerleave', leave);
  card.addEventListener('focusout', leave);
  card.addEventListener('keydown', escape);

  const update = (next: WebShellModelPickerItemContext) => {
    context = next;
    label.textContent = next.model.label;
    content.dataset.selected = String(next.isSelected);
    content.dataset.sessionId = next.sessionId;
  };
  update(initial);
  return {
    update(next) {
      count('updates');
      update(next);
    },
    // 【補足】dispose では登録したリスナー・属性・追加要素をすべて元に戻す。
    // 行要素自体は Web Shell 側の所有物なので、ホストが残したものは確実に掃除する必要がある。
    dispose() {
      count('disposes');
      initial.rowElement.removeEventListener('pointerenter', enter);
      initial.rowElement.removeEventListener('pointerleave', leave);
      initial.rowElement.removeEventListener('focus', focus);
      initial.rowElement.removeEventListener('blur', leave);
      initial.rowElement.removeEventListener('click', touch);
      initial.rowElement.removeAttribute('aria-describedby');
      card.remove();
      content.remove();
    },
  };
};

// 【補足】失敗するマウント関数。failure=throw なら例外を投げ、それ以外は undefined を返して
// 「このモデルは独自表示しない」と辞退する。どちらでも既定の行表示に戻ることを spec が検証する。
const failRow: WebShellModelPickerMount<
  WebShellModelPickerItemContext
> = () => {
  if (params.get('failure') === 'throw') {
    throw new Error('Example host mount failed');
  }
  return undefined;
};
const modelPicker: WebShellModelPickerOptions = {
  mountHeader,
  displayContentByModelId: {
    [alpha]: mountRow,
    [beta]: mountRow,
    [gamma]: params.has('failure') ? failRow : mountRow,
  },
};

// 【補足】デモ画面本体。customization は useMemo で参照を固定する（マウント関数の参照は
// 安定させる必要があるため。model-picker.ts の型コメント参照）。
function Demo() {
  const [current, setCurrent] = useState({ left: alpha, right: beta });
  const [reasoning, setReasoning] = useState(params.get('reasoning') === '1');
  const [theme, setTheme] = useState<WebShellTheme>(
    params.get('theme') === 'light' ? 'light' : 'dark',
  );
  const [shadow, setShadow] = useState(params.get('shadow') === '1');
  const portalHost = useRef<HTMLDivElement>(null);
  const [portalRoot, setPortalRoot] = useState<HTMLElement | null>(null);
  const customization = useMemo(
    () => ({ modelPicker, fileUploadEnabled: false }),
    [],
  );
  // 【補足】ポータルルート（ポップオーバー等の描画先）を用意する。shadow=true なら
  // ホスト要素に Shadow DOM を作り、その中にスタイルを注入してからマウント先 div を置く。
  // useLayoutEffect は描画直後・画面反映前に同期実行されるため、ちらつきなく差し替えられる。
  // return のクリーンアップで shadow 切替時に前のマウント先とスタイルを撤去する。
  useLayoutEffect(() => {
    const host = portalHost.current!;
    const parent = shadow
      ? (host.shadowRoot ?? host.attachShadow({ mode: 'open' }))
      : host;
    const mount = host.ownerDocument.createElement('div');
    mount.dataset.webShellRoot = '';
    mount.dataset.webShellShadcn = '';
    const removeStyles = shadow
      ? installWebShellShadowStyles(parent as ShadowRoot)
      : () => undefined;
    parent.append(mount);
    setPortalRoot(mount);
    return () => {
      setPortalRoot(null);
      mount.remove();
      removeStyles();
    };
  }, [shadow]);
  useLayoutEffect(() => {
    const className = `theme-${theme}${theme === 'dark' ? ' dark' : ''}`;
    document.documentElement.className = className;
    if (portalRoot) portalRoot.className = className;
  }, [portalRoot, theme]);
  // 【補足】テストが 'model-picker-current-model' カスタムイベントで外部から現在モデルを
  // 変更できるようにする（ピッカーを開いたまま update が呼ばれるかの検証用）。
  // `[change.pane]: ...` は計算されたプロパティ名（computed property）。
  useEffect(() => {
    const update = (event: Event) => {
      const change = (
        event as CustomEvent<{ pane: 'left' | 'right'; modelId: string }>
      ).detail;
      setCurrent((previous) => ({
        ...previous,
        [change.pane]: change.modelId,
      }));
    };
    window.addEventListener('model-picker-current-model', update);
    return () =>
      window.removeEventListener('model-picker-current-model', update);
  }, []);

  // 【補足】portalHost の div に key={String(shadow)} を付け、shadow 切替時に要素ごと作り直す
  // （一度 attachShadow した要素は Shadow DOM を外せないため【推測】）。
  return (
    <I18nProvider language="en">
      <ThemeProvider value={theme}>
        <WebShellCustomizationProvider value={customization}>
          <WebShellPortalRootContext.Provider value={portalRoot}>
            <main
              data-web-shell-root=""
              data-web-shell-shadcn=""
              className={`theme-${theme}${theme === 'dark' ? ' dark' : ''}`}
              style={{
                minHeight: '100vh',
                padding: 24,
                fontFamily: 'system-ui, sans-serif',
                color: 'var(--foreground)',
                background: 'var(--background)',
              }}
            >
              <h1>Model picker content</h1>
              <p>Fictional models and prices for embedding-host acceptance.</p>
              <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap' }}>
                <button onClick={() => setReasoning((value) => !value)}>
                  Toggle reasoning
                </button>
                <button
                  onClick={() =>
                    setTheme((value) => (value === 'dark' ? 'light' : 'dark'))
                  }
                >
                  Toggle theme
                </button>
                <button onClick={() => setShadow((value) => !value)}>
                  Toggle shadow
                </button>
              </div>
              <div
                style={{
                  display: 'flex',
                  gap: 24,
                  flexWrap: 'wrap',
                  marginTop: 160,
                }}
              >
                {(['left', 'right'] as const).map((name) => (
                  <section
                    key={name}
                    data-demo-composer={name}
                    style={{ flex: '1 1 380px', minWidth: 0 }}
                  >
                    <h2>{name} composer</h2>
                    <ChatEditor
                      onSubmit={() => undefined}
                      commands={[]}
                      currentModel={current[name]}
                      availableModels={models}
                      unavailableModels={unavailableModels}
                      visibleToolbarActions={['model']}
                      attachmentsEnabled={false}
                      workspaceFeaturesEnabled={false}
                      disableLegacyHistoryFallback
                      composerScopeKey={`demo-${name}`}
                      modelPickerScope={{
                        sessionId: `demo-${name}`,
                        workspaceId: `workspace-${name}`,
                        workspaceCwd: `/example/${name}`,
                        daemonBaseUrl: `https://${name}.example.invalid/proxy`,
                      }}
                      reasoning={
                        reasoning
                          ? {
                              enabled: true,
                              effort: 'medium',
                              efforts: ['low', 'medium', 'high'],
                            }
                          : undefined
                      }
                      onSelectModel={(id) => {
                        count(
                          name === 'left'
                            ? 'leftSelections'
                            : 'rightSelections',
                        );
                        setCurrent((previous) => ({ ...previous, [name]: id }));
                      }}
                    />
                  </section>
                ))}
              </div>
              <div
                key={String(shadow)}
                ref={portalHost}
                data-demo-portal-host=""
              />
              <button
                data-testid="outside"
                style={{ position: 'fixed', right: 24, bottom: 24 }}
              >
                Outside picker
              </button>
            </main>
          </WebShellPortalRootContext.Provider>
        </WebShellCustomizationProvider>
      </ThemeProvider>
    </I18nProvider>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Demo />
  </StrictMode>,
);
