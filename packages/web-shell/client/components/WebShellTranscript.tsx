// 【補足】このファイルの役割: デーモンの書き起こしブロック（DaemonTranscriptBlock[]）を受け取り、
// 読み取り専用の会話ログとして描画する埋め込み用コンポーネント WebShellTranscript を提供する。
// - パッケージ公開 API: client/transcript.ts（'@qwen-code/web-shell/transcript'）と client/index.ts から再エクスポート。
//   ホストアプリが過去セッションの閲覧・共有ページなどに埋め込む用途。メインのチャット画面（App.tsx）とは別物。
// - 処理の流れ: blocks → transcriptBlocksToLocalizedMessages() でメッセージ配列に変換 → 各種 Context
//   （テーマ、i18n、カスタマイズ、TODO 等）で包んで MessageList に渡す。
// - renderMode: 'readonly'（通常表示）/'document'（印刷・文書向け: 仮想スクロール無効・折りたたみ無し）。
// 【補足】CSS の副作用 import（globals.css, katex.min.css）は、このコンポーネントを単体で使っても
// スタイルが読み込まれるようにするため。
import { getSourceEntries } from './sources/sourceEntries';
import '../styles/globals.css';
import 'katex/dist/katex.min.css';
import {
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactElement,
} from 'react';
import type {
  DaemonTranscriptBlock,
  SessionSource,
  DaemonSessionAttachmentReference,
} from '@qwen-code/sdk/daemon';
import { CompactModeContext, TodoContextsProvider } from '../WebShellContexts';
import {
  WebShellCustomizationProvider,
  type AssistantTurnFooterRenderer,
  type WebShellArtifactCustomization,
  type ComposerTagRenderer,
  type MarkdownTableMode,
  type ToolHeaderExtraRenderer,
  type UserMessageContentParser,
  type UserMessageContentRenderer,
  type WebShellComposerTagIconMap,
  type WebShellMarkdownCustomization,
  type WebShellSource,
  type WebShellSourceReference,
  type WebShellSourceIconResolver,
} from '../customization';
import { ErrorBoundary } from './ErrorBoundary';
import { MessageList } from './MessageList';
import { DaemonStatusCardsContext } from './messages/daemon-status-cards-context';
import { DAEMON_STATUS_CARD_RENDERERS } from './messages/daemon-status-cards';
import { RootErrorFallback } from './RootErrorFallback';
import {
  I18nProvider,
  normalizeLanguage,
  useTranslator,
  type WebShellLanguage,
} from '../i18n';
import { transcriptBlocksToLocalizedMessages } from '../adapters/localizedMessages';
import { WebShellPortalRootContext } from '../portalRoot';
import { computeTodoDetails, computeTodoTimeline } from '../utils/todos';
import {
  ThemeProvider,
  WebShellThemeId,
  type WebShellTheme,
} from '../themeContext';
import {
  TranscriptDocumentExpandedProvider,
  TranscriptRenderModeProvider,
} from '../transcriptRenderMode';
import styles from '../App.module.css';
import { McpAppHostContext } from '../mcpAppHostContext';

// 【補足】会話列の既定の最大幅（px）と、シェル両側の左右パディング合計（px）。
const DEFAULT_CHAT_MAX_WIDTH = 1000;
const CHAT_SHELL_HORIZONTAL_PADDING = 40;

// 【補足】埋め込み側が渡せる props。表示データ（blocks）、見た目（theme, chatMaxWidth 等）、
// 出典（sources 系）、各種レンダラーの差し替え（render* / parse*）などのカスタマイズ項目から成る。
export interface WebShellTranscriptProps {
  blocks: readonly DaemonTranscriptBlock[];
  renderMode?: 'readonly' | 'document';
  theme?: WebShellTheme;
  language?:
    | 'en'
    | 'zh-CN'
    | 'zh'
    | 'zh-cn'
    | 'zh-TW'
    | 'zh-tw'
    | 'zh-HK'
    | 'zh-hk'
    | 'zh-Hant'
    | 'zh-hant'
    | 'zh-MO'
    | 'zh-mo'
    | 'ru'
    | 'ru-ru';
  className?: string;
  style?: CSSProperties;
  chatMaxWidth?: number;
  workspaceCwd?: string;
  compactThinking?: boolean;
  documentExpanded?: boolean;
  collapseCompletedTurns?: boolean;
  markdownTableMode?: MarkdownTableMode;
  virtualScrollThreshold?: number;
  /** Extra transcript rows to render on each side of the viewport when virtualized. Defaults to 15. （仮想スクロール時、ビューポートの上下それぞれに余分に描画しておく行数。既定は 15） */
  overscan?: number;
  markdown?: WebShellMarkdownCustomization;
  sourceSessionId?: string;
  sources?: readonly SessionSource[];
  sourceAttachments?: readonly DaemonSessionAttachmentReference[];
  sourceReferences?: readonly WebShellSourceReference[];
  getAssistantSourcesIcon?: WebShellSourceIconResolver;
  onSourceOpen?: (source: WebShellSource) => void;
  composerTagIcons?: WebShellComposerTagIconMap;
  renderToolHeaderExtra?: ToolHeaderExtraRenderer;
  artifact?: WebShellArtifactCustomization;
  parseUserMessageContent?: UserMessageContentParser;
  renderUserMessageContent?: UserMessageContentRenderer;
  renderComposerTag?: ComposerTagRenderer;
  renderComposerTagTooltip?: ComposerTagRenderer;
  renderAssistantTurnFooter?: AssistantTurnFooterRenderer;
  mcpAppBaseUrl?: string;
}

// 【補足】表示言語の決定順: (1) props.language → (2) URL クエリの ?language= / ?lang= → (3) ブラウザの言語。
// SSR など window が無い環境では 'en'。
function resolveLanguage(
  language: WebShellTranscriptProps['language'],
): WebShellLanguage {
  if (language !== undefined) return normalizeLanguage(language);
  if (typeof window === 'undefined') return 'en';
  const params = new URLSearchParams(window.location.search);
  return normalizeLanguage(
    params.get('language') ?? params.get('lang') ?? navigator.language,
  );
}

function getChatWidthStyle(chatMaxWidth: number | undefined): CSSProperties {
  const width =
    typeof chatMaxWidth === 'number' &&
    Number.isFinite(chatMaxWidth) &&
    chatMaxWidth > 0
      ? chatMaxWidth
      : DEFAULT_CHAT_MAX_WIDTH;
  const contentWidth = `${width}px`;
  // Reserve timeline gutters where they fit without over-shrinking phone layouts.
  // （収まる範囲でタイムライン用の左右の余白〔gutter〕を確保しつつ、スマホのレイアウトを縮めすぎない。）
  // 【補足】cqw はコンテナクエリ単位（コンテナ幅の 1%）。結果は CSS カスタムプロパティとして返し、
  // App.module.css 側のレイアウトで参照される。
  const responsiveContentWidth = `min(${contentWidth}, clamp(440px, 85cqw, calc(100cqw - 128px)))`;
  const regularShellWidth = `calc(${contentWidth} + ${CHAT_SHELL_HORIZONTAL_PADDING}px)`;
  const shellWidth = `calc(${responsiveContentWidth} + ${CHAT_SHELL_HORIZONTAL_PADDING}px)`;
  return {
    '--chat-regular-content-width': contentWidth,
    '--chat-regular-shell-width': regularShellWidth,
    '--chat-content-width': contentWidth,
    '--chat-responsive-content-width': responsiveContentWidth,
    '--chat-shell-width': shellWidth,
  } as CSSProperties;
}

function WebShellTranscriptContent({
  blocks,
  renderMode = 'readonly',
  theme = WebShellThemeId.Dark,
  language,
  className,
  style,
  chatMaxWidth,
  workspaceCwd = '',
  compactThinking = false,
  documentExpanded = true,
  collapseCompletedTurns,
  markdownTableMode = 'basic',
  virtualScrollThreshold,
  overscan,
  markdown,
  sourceSessionId,
  sources,
  sourceAttachments,
  sourceReferences,
  getAssistantSourcesIcon,
  onSourceOpen,
  composerTagIcons,
  artifact,
  renderToolHeaderExtra,
  parseUserMessageContent,
  renderUserMessageContent,
  renderComposerTag,
  renderComposerTagTooltip,
  renderAssistantTurnFooter,
  mcpAppBaseUrl,
}: WebShellTranscriptProps): ReactElement {
  // 【補足】document モードでは完了ターンの折りたたみを無効にし、表は常に basic 表示にする
  // （印刷・文書出力で内容が隠れないようにするため）。
  const documentMode = renderMode === 'document';
  const effectiveCollapseCompletedTurns =
    !documentMode && (collapseCompletedTurns ?? true);
  const effectiveMarkdownTableMode = documentMode ? 'basic' : markdownTableMode;
  const resolvedLanguage = resolveLanguage(language);
  const t = useTranslator(resolvedLanguage);
  const messages = useMemo(
    () => transcriptBlocksToLocalizedMessages(blocks, t, documentMode),
    [blocks, documentMode, t],
  );
  const sourceEntries = useMemo(
    () => getSourceEntries(sources ?? [], sourceAttachments ?? []),
    [sources, sourceAttachments],
  );
  const todoDetails = useMemo(() => computeTodoDetails(messages), [messages]);
  const todoTimeline = useMemo(() => computeTodoTimeline(messages), [messages]);
  // 【補足】カスタマイズ設定をまとめたオブジェクト。useMemo で参照を安定させ、Context 経由で
  // 配下の全コンポーネントが不要に再レンダーされるのを防ぐ。
  const customization = useMemo(
    () => ({
      artifact,
      composerTagIcons,
      renderToolHeaderExtra,
      parseUserMessageContent,
      renderUserMessageContent,
      renderComposerTag,
      renderComposerTagTooltip,
      renderAssistantTurnFooter,
      compactThinking,
      collapseCompletedTurns: effectiveCollapseCompletedTurns,
      markdownTableMode: effectiveMarkdownTableMode,
      overscan,
      markdown,
      sourceReferences,
      getAssistantSourcesIcon,
    }),
    [
      artifact,
      effectiveCollapseCompletedTurns,
      compactThinking,
      composerTagIcons,
      markdown,
      sourceReferences,
      getAssistantSourcesIcon,
      effectiveMarkdownTableMode,
      overscan,
      parseUserMessageContent,
      renderAssistantTurnFooter,
      renderComposerTag,
      renderComposerTagTooltip,
      renderToolHeaderExtra,
      renderUserMessageContent,
    ],
  );
  const rootRef = useRef<HTMLDivElement>(null);
  const [portalRoot, setPortalRoot] = useState<HTMLElement | null>(null);
  const portalVariableNamesRef = useRef<Set<string>>(new Set());
  const rootClassName = [
    styles.app,
    styles.appChat,
    theme === WebShellThemeId.Light ? styles.themeLight : styles.themeDark,
    theme === WebShellThemeId.Dark ? 'dark' : undefined,
    className,
  ]
    .filter(Boolean)
    .join(' ');
  const rootStyle = useMemo(
    () => ({ ...style, ...getChatWidthStyle(chatMaxWidth) }),
    [chatMaxWidth, style],
  );

  // 【補足】ポップオーバーやダイアログ（Radix のポータル）の描画先となる要素を document.body 直下に作る。
  // AGENTS.md の規約どおり、ポータル系コンポーネントは useWebShellPortalRoot() でこの要素を使う。
  useLayoutEffect(() => {
    if (typeof document === 'undefined') return;
    const root = document.createElement('div');
    root.dataset.webShellPortalRoot = '';
    root.dataset.webShellShadcn = '';
    document.body.appendChild(root);
    setPortalRoot(root);
    return () => {
      root.remove();
      setPortalRoot(null);
    };
  }, []);

  // 【補足】ポータルルートはシェルのルート要素の外（body 直下）にあるため、テーマの CSS 変数が継承されない。
  // そこでルート要素の計算済みスタイルから `--` で始まるカスタムプロパティをすべてポータルルートへコピーし、
  // 不要になった変数は削除する。ルートや祖先要素の class/style/data-theme/lang の変化（MutationObserver）と
  // ウィンドウのリサイズを監視し、requestAnimationFrame で 1 フレームに 1 回へまとめて再同期する。
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root || !portalRoot) return;
    let frameId: number | null = null;
    const syncVariables = () => {
      frameId = null;
      const computedStyle = getComputedStyle(root);
      const nextNames = new Set<string>();
      portalRoot.dataset.webShellShadcn = '';
      portalRoot.classList.toggle('dark', theme === WebShellThemeId.Dark);
      portalRoot.lang = resolvedLanguage;
      for (let index = 0; index < computedStyle.length; index += 1) {
        const name = computedStyle[index];
        if (!name.startsWith('--')) continue;
        nextNames.add(name);
        portalRoot.style.setProperty(
          name,
          computedStyle.getPropertyValue(name),
        );
      }
      for (const name of portalVariableNamesRef.current) {
        if (!nextNames.has(name)) portalRoot.style.removeProperty(name);
      }
      portalVariableNamesRef.current = nextNames;
    };
    const scheduleSync = () => {
      if (frameId === null) frameId = requestAnimationFrame(syncVariables);
    };
    syncVariables();
    const observer = new MutationObserver(scheduleSync);
    let element: HTMLElement | null = root;
    while (element) {
      observer.observe(element, {
        attributes: true,
        attributeFilter: ['class', 'style', 'data-theme', 'lang'],
      });
      element = element.parentElement;
    }
    window.addEventListener('resize', scheduleSync);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', scheduleSync);
      if (frameId !== null) cancelAnimationFrame(frameId);
    };
  }, [portalRoot, resolvedLanguage, rootClassName, rootStyle, theme]);

  // 【補足】下の JSX にある CompactModeContext 直前の既存コメントの訳:
  // 埋め込み用の読み取り専用 transcript API（メインチャットではない）: ホストが完全な記録を見られるよう
  // ツールグループを結合せずに表示する。メインアプリで常時有効なコンパクト表示とは独立させる。
  // 【補足】MessageList には承認待ち無し・応答中でない固定値を渡し、document モードでは
  // 仮想スクロールを事実上無効化（閾値を Number.MAX_SAFE_INTEGER）して全行を描画する。
  return (
    <ThemeProvider value={theme}>
      <I18nProvider language={resolvedLanguage}>
        <McpAppHostContext.Provider value={mcpAppBaseUrl}>
          <WebShellPortalRootContext.Provider value={portalRoot}>
            <TranscriptRenderModeProvider value={renderMode}>
              <TranscriptDocumentExpandedProvider value={documentExpanded}>
                <WebShellCustomizationProvider value={customization}>
                  <TodoContextsProvider
                    timeline={todoTimeline}
                    details={todoDetails}
                  >
                    <DaemonStatusCardsContext.Provider
                      value={DAEMON_STATUS_CARD_RENDERERS}
                    >
                      {/* Embedded read-only transcript API (not the main chat):
                        keep tool groups unmerged so hosts see the full record,
                        independent of the main app's always-on compact view. */}
                      <CompactModeContext.Provider value={false}>
                        <div
                          ref={rootRef}
                          className={rootClassName}
                          style={rootStyle}
                          data-web-shell-root
                          data-web-shell-shadcn
                          data-transcript-render-mode={renderMode}
                          data-document-expanded={
                            documentMode ? String(documentExpanded) : undefined
                          }
                          lang={resolvedLanguage}
                        >
                          <div
                            className={`${styles.content} ${styles.contentHasMessages}`}
                          >
                            <MessageList
                              messages={messages}
                              sourceSessionId={sourceSessionId}
                              sourceEntries={
                                documentMode ? undefined : sourceEntries
                              }
                              onSourceOpen={onSourceOpen}
                              pendingApproval={null}
                              isResponding={false}
                              workspaceCwd={workspaceCwd}
                              virtualScrollThreshold={
                                documentMode
                                  ? Number.MAX_SAFE_INTEGER
                                  : virtualScrollThreshold
                              }
                              hideSessionTimeline={documentMode}
                            />
                          </div>
                        </div>
                      </CompactModeContext.Provider>
                    </DaemonStatusCardsContext.Provider>
                  </TodoContextsProvider>
                </WebShellCustomizationProvider>
              </TranscriptDocumentExpandedProvider>
            </TranscriptRenderModeProvider>
          </WebShellPortalRootContext.Provider>
        </McpAppHostContext.Provider>
      </I18nProvider>
    </ThemeProvider>
  );
}

// 【補足】公開エントリポイント。本体を ErrorBoundary で包み、描画中の例外でホストアプリ全体が
// 落ちないようにする。blocks か言語が変わると resetKeys によりエラー状態が自動解除される。
export function WebShellTranscript(
  props: WebShellTranscriptProps,
): ReactElement {
  const language = resolveLanguage(props.language);
  return (
    <ErrorBoundary
      label="web-shell-transcript-root"
      resetKeys={[props.blocks, language]}
      fallback={(error, reset) => (
        <RootErrorFallback error={error} onRetry={reset} language={language} />
      )}
    >
      <WebShellTranscriptContent {...props} />
    </ErrorBoundary>
  );
}
