// 【補足】このファイルの役割: npm パッケージ @qwen-code/web-shell の公開エントリポイント（ライブラリの入口）。
// - 外部の製品（ホストページ）に組み込むための React コンポーネント WebShell / WebShellWithProviders /
//   StandaloneWebShell / WebShellTranscript / ManagedAgentWebShell と、カスタマイズ用の型を re-export する。
// - ここで export したものだけが利用者に見える公開 API になる（Java でいう public なパッケージ API）。
// - `export type { ... } from` は型だけを再公開する構文で、実行時のコードには含まれない。
// ビルドは packages/web-shell/vite.lib.config.ts が行う。
import { type ReactNode } from 'react';
import type { WebShellUrlNavigationOptions } from './navigation';
export type { WebShellUrlNavigationOptions, WebShellPage } from './navigation';
import {
  DaemonWorkspaceProvider,
  type DaemonProductSessionContext,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { App, type WebShellProps } from './App';
import {
  BrowserTurnNotifications,
  type WebShellBrowserNotificationsOptions,
} from './browser-turn-notifications';
import { ErrorBoundary } from './components/ErrorBoundary';
import { RootErrorFallback } from './components/RootErrorFallback';
import { WorkspaceSessionProvider } from './components/WorkspaceSessionProvider';
import { normalizeLanguage, type WebShellLanguage } from './i18n';
import type { WebShellSessionAdapter } from './daemon/session/session-adapter';
export type { WebShellSessionAdapter } from './daemon/session/session-adapter';
export { WebShellTranscript } from './components/WebShellTranscript';
export type { WebShellTranscriptProps } from './components/WebShellTranscript';
export * from './daemon-react-sdk';
export type { WebShellApprovalMode } from './utils/planMode';
export type { WebShellBrowserNotificationsOptions } from './browser-turn-notifications';
export {
  JavaManagedAgentClient,
  JavaManagedAgentHttpError,
  type JavaAgentCommandAdmission,
  type JavaAgentTurnAdmission,
  type JavaAgentEnvironment,
  type JavaAgentEvent,
  type JavaAgentSession,
  type JavaAgentTranscript,
  type JavaAgentTurn,
  type JavaManagedAgentClientOptions,
} from './components/managed/java-managed-agent-client';
export {
  createJavaManagedAgentProvider,
  type JavaManagedAgentProviderOptions,
} from './components/managed/java-managed-agent-provider';
export type {
  ManagedSideQuery,
  ManagedSideQueryKind,
  ManagedSideQueryCreate,
  ManagedSideQueryContext,
  ManagedSideQueryPage,
  ManagedSideQueriesProvider,
} from './components/managed/managed-side-query-types';
export {
  ManagedAgentWebShell,
  type ManagedAgentWebShellProps,
} from './ManagedAgentWebShell';
export type {
  ManagedArtifact,
  ManagedArtifactPage,
  ManagedArtifactResponse,
  ManagedArtifactSave,
  ManagedToolResult,
  ManagedToolResultReader,
  ManagedToolResultResponse,
  ManagedWorkspaceArtifactReader,
} from './components/managed/managed-tool-result-types';
export {
  type ManagedAgentCommandOptions,
  type ManagedAgentPendingAction,
  type ManagedAgentPendingPermissionAction,
  type ManagedAgentPendingQuestionAction,
  type ManagedAgentQuestionAnswer,
  type ManagedAgentQuestionResponse,
  type ManagedAgentActionResponse,
  type ManagedAgentProvider,
  type ManagedAgentRequestOptions,
  type ManagedAgentRuntimeState,
  type ManagedAgentSessionEvent,
  type ManagedAgentSessionEventType,
  type ManagedAgentSessionPhase,
  type ManagedAgentSessionSummary,
  type ManagedAgentSessionTranscript,
  type ManagedAgentTurnAdmission,
  type ManagedRuntimeNode,
  type ManagedWorkspaceDirectory,
  type ManagedWorkspaceCreateOperation,
  type ManagedWorkspaceRegistration,
} from './components/managed/managed-agent-provider';

// 【補足】WebShellWithProviders に渡せる props。WebShell の props に加え、デーモン接続（baseUrl・token）や
// 対象セッション/ワークスペースの指定など、内部で Provider を組み立てるための設定を持つ。
export interface WebShellWithProvidersProps extends WebShellProps {
  /** Unmount the chat view and its portals while keeping the daemon session attached. （デーモンセッションへの接続は保ったまま、チャット画面とそのポータルをアンマウントする） */
  viewHidden?: boolean;
  /**
   * Opt in to URL routing. Explicit initial session target props override the
   * URL; later target prop changes replace it. Stop host history writes when
   * enabled. Omit to keep host-owned navigation. basePath defaults to root.
   *
   * 日本語
   * URL ルーティングを有効にする（オプトイン）。初期表示セッションを明示する props は URL より優先され、
   * その後に props が変わった場合は URL を置き換える。有効にした場合、ホスト側は履歴（history）への書き込みを
   * やめること。省略するとナビゲーションはホスト側が管理する。basePath の既定値はルート。
   */
  urlNavigation?: WebShellUrlNavigationOptions;
  /** Connect browser notifications with optional branding and an initial preference (off by default). （ブラウザ通知を接続する。ブランディングと初期設定を任意で指定可能。既定はオフ） */
  browserNotifications?: WebShellBrowserNotificationsOptions;
  /** Daemon API base URL. Defaults to the browser origin when omitted. （デーモン API のベース URL。省略時はブラウザのオリジン） */
  baseUrl?: string;
  /** Optional host integration for an explicitly selected standalone session. （明示的に選んだスタンドアロンセッション用の、任意のホスト連携アダプター） */
  sessionAdapter?: WebShellSessionAdapter;
  /** Bearer token passed to daemon requests. （デーモンへのリクエストに付ける Bearer トークン） */
  token?: string;
  /** Session id to load. Undefined starts on an empty page. （読み込むセッション ID。未指定なら空のページから始まる） */
  sessionId?: string;
  /** Registered daemon workspace id for the session. Undefined uses primary. （セッションが属する、デーモンに登録済みのワークスペース ID。未指定ならプライマリを使う） */
  workspaceId?: string;
  /** Registered daemon workspace path for the session. Takes precedence over workspaceId. （セッションが属する登録済みワークスペースのパス。workspaceId より優先） */
  workspaceCwd?: string;
  /** Explicit product context. Use standalone without workspaceId/workspaceCwd. （明示的な製品コンテキスト。standalone は workspaceId/workspaceCwd なしで使う） */
  sessionContext?: DaemonProductSessionContext;
  /**
   * Workspace path to lock this shell to. Missing paths are registered
   * persistently before rendering. Takes precedence over workspaceCwd and workspaceId.
   *
   * 日本語
   * このシェルを固定するワークスペースのパス。未登録のパスは描画前に永続的に登録される。
   * workspaceCwd や workspaceId より優先される。
   */
  lockWorkspaceCwd?: string;
  /** Client identity to reuse when attaching to an externally created session. （外部で作られたセッションに接続するとき再利用するクライアント ID） */
  clientId?: string;
  /**
   * Restart a live SSE event stream after each accepted prompt. Disabled by
   * default. A stream that is already down is always rebuilt immediately on
   * prompt admission, regardless of this flag.
   *
   * 日本語
   * プロンプトが受理されるたびに、稼働中の SSE（Server-Sent Events）イベントストリームを張り直す。既定は無効。
   * 既に切れているストリームは、このフラグに関係なく、プロンプト受理時に必ずすぐ再構築される。
   */
  restartSseOnPrompt?: boolean;
  /** Persisted transcript records requested per page. Defaults to 100; valid range is 1–500. （保存済み会話履歴を 1 ページで何件取得するか。既定 100、有効範囲 1〜500） */
  historyPageSize?: number;
}

// 【補足】baseUrl 未指定ならブラウザのオリジンを使う。SSR（サーバー側描画）など window が無い環境では空文字。
function resolveBaseUrl(baseUrl: string | undefined): string {
  if (baseUrl) return baseUrl;
  if (typeof window !== 'undefined') return window.location.origin;
  return '';
}

/**
 * Top-level boundary so a catastrophic render failure degrades to a recoverable
 * fallback instead of taking down the host page. Place it at the outermost point
 * each entry owns: a boundary nested *inside* the daemon providers can't catch a
 * throw from the providers themselves, so the batteries-included paths wrap the
 * providers too.
 *
 * 日本語
 * 最上位のエラー境界（Error Boundary）。描画中の致命的な失敗があってもホストページごと落とさず、
 * 復旧可能なフォールバック画面に縮退させる。各エントリが所有する最も外側に置くこと。
 * デーモンの Provider の「内側」に置いた境界は、Provider 自身が投げた例外を捕捉できないため、
 * 全部入り（batteries-included）の経路では Provider ごと包んでいる。
 * 【補足】Error Boundary は子コンポーネントの描画中の例外を捕まえる React の仕組みで、Java の try/catch を
 * コンポーネントツリーに対して張るイメージ。
 */
function RootBoundary({
  language,
  children,
}: {
  language?: WebShellLanguage;
  children: ReactNode;
}) {
  return (
    <ErrorBoundary
      label="web-shell-root"
      fallback={(error, reset) => (
        <RootErrorFallback error={error} onRetry={reset} language={language} />
      )}
    >
      {children}
    </ErrorBoundary>
  );
}

/**
 * Low-level UI component. Requires ancestor `DaemonWorkspaceProvider` and
 * `DaemonSessionProvider` from `@qwen-code/web-shell`. The consumer
 * owns those providers, so this boundary covers only what we render (`App`).
 *
 * 日本語
 * 低レベルの UI コンポーネント。祖先に `@qwen-code/web-shell` の `DaemonWorkspaceProvider` と
 * `DaemonSessionProvider` が必要。それらの Provider は利用者側が所有するので、このエラー境界が
 * 守るのはこちらが描画するもの（`App`）だけ。
 */
export function WebShell(props: WebShellProps) {
  return (
    <RootBoundary
      language={props.language ? normalizeLanguage(props.language) : undefined}
    >
      <App {...props} />
    </RootBoundary>
  );
}

/**
 * Batteries-included component for product integrations. It wraps WebShell
 * with both daemon providers, so MCP/tools/skills/memory/agents/session APIs
 * are available without extra setup.
 *
 * 日本語
 * 製品組み込み用の全部入りコンポーネント。WebShell を両方のデーモン Provider で包むので、
 * MCP/ツール/スキル/メモリ/エージェント/セッションの各 API が追加設定なしで使える。
 * 【補足】構成（外側から）: RootBoundary → BrowserTurnNotifications → DaemonWorkspaceProvider →
 * WorkspaceSessionProvider（内部でセッション Provider と App を描画）。
 */
export function WebShellWithProviders(props: WebShellWithProvidersProps) {
  const {
    browserNotifications,
    urlNavigation,
    baseUrl,
    sessionAdapter,
    token,
    sessionId,
    workspaceId,
    workspaceCwd,
    sessionContext,
    lockWorkspaceCwd,
    clientId,
    restartSseOnPrompt,
    historyPageSize,
    viewHidden,
    ...webShellProps
  } = props;
  const resolvedBaseUrl = resolveBaseUrl(baseUrl);
  // 【補足】sessionAdapter は、standalone コンテキストでワークスペースの指定が一切ない場合にだけ有効にする。
  // ワークスペースが指定されているなら通常のデーモン管理セッションとして扱うため、アダプターは渡さない。
  const standaloneAdapter =
    sessionContext?.kind === 'standalone' &&
    !lockWorkspaceCwd &&
    !workspaceCwd &&
    !workspaceId
      ? sessionAdapter
      : undefined;
  const shell = (
    <DaemonWorkspaceProvider
      baseUrl={resolvedBaseUrl}
      token={token}
      sessionAdapter={standaloneAdapter}
    >
      <WorkspaceSessionProvider
        urlNavigation={urlNavigation}
        sessionId={sessionId}
        workspaceId={workspaceId}
        workspaceCwd={workspaceCwd}
        sessionContext={sessionContext}
        sessionAdapter={standaloneAdapter}
        lockWorkspaceCwd={lockWorkspaceCwd}
        clientId={clientId}
        restartSseOnPrompt={restartSseOnPrompt}
        historyPageSize={historyPageSize}
        viewHidden={viewHidden}
        webShellProps={webShellProps}
      />
    </DaemonWorkspaceProvider>
  );

  return (
    <RootBoundary
      language={
        webShellProps.language
          ? normalizeLanguage(webShellProps.language)
          : undefined
      }
    >
      <BrowserTurnNotifications
        language={normalizeLanguage(webShellProps.language)}
        options={browserNotifications}
        active={browserNotifications !== undefined}
      >
        {shell}
      </BrowserTurnNotifications>
    </RootBoundary>
  );
}

/** Alias for consumers who prefer a standalone naming style. （standalone という名前を好む利用者向けの別名） */
export const StandaloneWebShell = WebShellWithProviders;

export type {
  WebShellApi,
  WebShellComposerPlaceholders,
  WebShellComposerPlaceholderState,
  WebShellSlashCommand,
  WebShellSlashCommandHandler,
  WebShellProps,
  WebShellSidebarOptions,
  BugReportInfo,
  SessionChangeEvent,
} from './App';
export type { WebShellShadowDom, WebShellShadowDomOptions } from './shadowDom';
export type { ToastTone } from './components/ToastHost';
export type {
  WebShellSidebarBranding,
  WebShellSidebarFooterItem,
  WebShellSidebarFooterOptions,
  WebShellSidebarLockedWorkspace,
  WebShellSidebarPrimaryNavOptions,
  WebShellSidebarPrimaryNavItem,
  WebShellSidebarSessionActionsOptions,
  WebShellSidebarSessionActionItem,
  WebShellSidebarSessionInlineActionItem,
  WebShellSidebarWorkspaceOverviewOptions,
  WorkspaceManagementTarget,
  WorkspaceOverviewItem,
} from './components/sidebar/WebShellSidebar';
export type { WebShellLanguage } from './i18n';
export type { WebShellTheme } from './themeContext';
export type { WebShellBrand, WebShellResolvedBrand } from './brandContext';
export type {
  CommandDisplayCategory,
  CommandDisplayCategoryOrder,
} from './utils/commandDisplay';
export type { ComposerToolbarAction } from './components/ChatEditor';
export type {
  CodeBlockRenderer,
  MarkdownContentSource,
  MarkdownTableMode,
  MarkdownRenderContext,
  ToolHeaderExtraRenderer,
  ToolHeaderExtraRenderInfo,
  ToolHeaderKind,
  ComposerTagClickHandler,
  ComposerTagRenderer,
  AssistantTurnFooterRenderer,
  UserMessageContentRenderer,
  UserMessageContentRenderInfo,
  UserMessageContentParser,
  ComposerHeaderRenderer,
  ComposerFooterRenderer,
  ComposerToolbarStartRenderer,
  ComposerToolbarRightRenderer,
  WebShellAtItemRenderInfo,
  WebShellAtItemRenderer,
  WebShellComposerApi,
  WebShellBuiltinComposerTagKind,
  WebShellBuiltinAtProviderId,
  WebShellBuiltinAtProvidersConfig,
  WebShellComposerInput,
  WebShellComposerTag,
  WebShellComposerTagIconMap,
  WebShellComposerTagKind,
  WebShellComposerTagOptions,
  WebShellComposerTagPlacement,
  WebShellComposerToolbarRenderInfo,
  WebShellComposerToolbarStartRenderInfo,
  WebShellComposerToolbarRightRenderInfo,
  WebShellComposerTextOptions,
  WelcomeFooterRenderer,
  WelcomeHeaderRenderer,
  ChatHeaderRenderer,
  ChatHeaderRenderInfo,
  WebShellChatHeaderItem,
  WebShellChatHeaderOptions,
  WebShellRightPanelItem,
  WebShellRightPanelOptions,
  WebShellEnvironmentPanelItem,
  WebShellEnvironmentPanelOptions,
  WebShellFooterRenderInfo,
  FooterRenderer,
  LoadingPhrasesResolver,
  WebShellAtProviderTab,
  WebShellAtItem,
  WebShellAtProvider,
  WebShellWorkspaceDirectoryPicker,
  WebShellBottomStatusItem,
  WebShellCodeBlockRenderInfo,
  WebShellMarkdownChartCustomization,
  WebShellMarkdownCustomization,
  WebShellFootnote,
  WebShellSource,
  WebShellSourceReference,
  WebShellSourceIconResolver,
  WebShellFootnoteIconResolver,
  WebShellFootnotePreviewInfo,
  WebShellFootnotePreviewHandle,
  WebShellFootnotePreviewMount,
  WebShellAssistantMessageInfo,
  WebShellAssistantTurnOutcome,
  WebShellAssistantTurnSettledEvent,
  WebShellAssistantTurnFooterRenderInfo,
  ArtifactImageRenderer,
  WebShellArtifactCustomization,
  WebShellIconSource,
  WebShellTaskInfo,
  WebShellUserMessagePart,
  WebShellAgentTask,
  WebShellShellTask,
  WebShellMonitorTask,
  WebShellWorkflowTask,
  WebShellPreparedSubmit,
  WebShellSubmitSnapshot,
  WebShellSessionArtifactsChange,
  WebShellSessionArtifactsChangeReason,
  WebShellModelInfo,
  WebShellSkillInfo,
  WebShellAssistantFeedbackInfo,
  WebShellAssistantFeedbackOptions,
  WebShellAssistantFeedbackRating,
  WebShellAssistantFeedbackUserMessage,
  AssistantFeedbackHandler,
} from './customization';
export type { WelcomeHeaderProps } from './components/WelcomeHeader';
export type {
  PaneHeaderActionsInfo,
  PaneHeaderActionsRenderer,
} from './components/ChatPane';
export type {
  ArtifactFilter,
  TurnOutputKind,
  TurnOutputOpenRequest,
} from './components/artifacts/TurnOutputs';
export {
  ECHARTS_FULLDATA_LANGUAGE,
  EchartsFullDataBlock,
  createMarkdownChartRegistry,
  createEchartsFullDataRenderer,
} from './components/messages/MarkdownChartRenderer';
export type {
  DatasetCell,
  EchartsFullDataBlockProps,
  EchartsFullDataOption,
  EchartsFullDataRefMeta,
  EchartsFullDataRefResolver,
  EchartsFullDataResolvedDataset,
  EchartsFullDataRendererOptions,
  EchartsInstance,
  EchartsRuntime,
  EchartsRuntimeLoader,
} from './components/messages/MarkdownChartRenderer';

export { WEB_SHELL_SETTING_ITEM_IDS } from './settings';
export type {
  WebShellSettingItemId,
  WebShellSettingsOptions,
} from './settings';

export type { WebShellModelManagementOptions } from './modelManagement';
export type {
  WebShellModelPickerContext,
  WebShellModelPickerItemContext,
  WebShellModelPickerMount,
  WebShellModelPickerOptions,
} from './model-picker';
export type {
  WebShellUnavailableModel,
  WebShellUnavailableModelTooltipHandle,
  WebShellUnavailableModelTooltipInfo,
  WebShellUnavailableModelTooltipMount,
} from './unavailableModels';
export type {
  WebShellMessageNavigationRequest,
  WebShellMessageNavigationResult,
} from './hooks/useMessageNavigation';
export { highlightCode } from './components/messages/codeHighlighter';
export type { CodeHighlightRequest } from './components/messages/codeHighlighter';

export {
  QwenSubscriptionPanel,
  QwenSubscriptionFlow,
} from './components/messages/QwenSubscriptionPanel';
