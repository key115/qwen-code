// 【補足】このファイルの役割: Web Shell を埋め込むホストアプリが UI を差し替え・拡張する
// ための「カスタマイズ」型群（WebShellCustomization とその部品）と、それを配る React
// コンテキストを定義する。
// - ホストは ./index.tsx から公開されたこれらの型を使い、WebShellCustomization オブジェクトを
//   作って渡す。./App.tsx や ./components/WebShellTranscript.tsx が
//   WebShellCustomizationProvider で配布し、各コンポーネントは useWebShellCustomization() で読む。
// - 中身はほぼ型定義のみ（実行時コードは末尾のコンテキスト 3 行だけ）。
// - 主な拡張点: Markdown 描画（コードブロック・チャート・脚注）、チャットヘッダー、
//   コンポーザー（入力欄）のタグ・@ メンション・ツールバー、フッター、評価（feedback）、
//   ファイルアップロード設定など。
// 【補足】`render*` 系は「情報オブジェクトを受け取り ReactNode を返す関数」で、null/undefined を
// 返すと組み込みの描画にフォールバックするものが多い（Java のストラテジーパターンに近い）。
import type { WebShellApprovalMode } from './utils/planMode';
import type { ArtifactFilter } from './components/artifacts/TurnOutputs';
import {
  createContext,
  useContext,
  type CSSProperties,
  type ComponentType,
  type ReactNode,
} from 'react';
import type { Components, Options } from 'react-markdown';
import type {
  ChartRendererRegistry,
  MarkdownChartLabelOverrides,
} from '@datafe-open/markdown-chart';
import type { MarkdownChartReactErrorHandler } from '@datafe-open/markdown-chart-react';
import type {
  DaemonInputAnnotation,
  DaemonSessionArtifact,
  DaemonSessionAttachmentReference,
  SessionSource,
  GoalSnapshotV2,
} from '@qwen-code/sdk/daemon';
import type {
  DaemonSessionActions,
  DaemonStreamingState,
} from '@qwen-code/web-shell/daemon-react-sdk';
import type { ACPToolCall } from './adapters/types';
import type { WelcomeHeaderProps } from './components/WelcomeHeader';
import type { WebShellTheme } from './themeContext';
import type { ComposerPlaceholderState } from './utils/composerInputState';
import type { WebShellModelPickerOptions } from './model-picker';

// 【補足】Markdown の出所: アシスタントの本文か、思考（thinking）表示か。
export type MarkdownContentSource = 'assistant' | 'thinking';

/** Select an existing directory on the connected daemon, or cancel with undefined. （接続中の daemon 上の既存ディレクトリを選択する。キャンセル時は undefined） */
export type WebShellWorkspaceDirectoryPicker = (opts?: {
  signal?: AbortSignal;
}) => Promise<string | undefined>;

export interface MarkdownRenderContext {
  source: MarkdownContentSource;
  /**
   * 当前消息的生成态；历史或静态内容为 false。所属 MessageList 空闲
   * （isResponding=false）时，恢复 replay 中残留的 streaming 标记也会被
   * 收口为 false，且已收口的行在会话重新响应时、内容不变的前提下保持收口。
   *
   * 日本語
   * 現在のメッセージが生成中かどうか。履歴や静的な内容では false。所属する MessageList が
   * アイドル（isResponding=false）のときは、復元時の replay に残った streaming 印も false に
   * 確定（収束）させる。確定済みの行は、セッションが再び応答を始めても、内容が変わらない限り
   * 確定状態のまま保たれる。
   */
  isStreaming: boolean;
}

export interface WebShellCodeBlockRenderInfo {
  /**
   * Raw fenced-code language from the markdown class name, restricted to safe
   * fence-language characters.
   *
   * 日本語
   * Markdown のクラス名から得た、コードフェンスの生の言語名。フェンス言語として安全な文字に
   * 制限されている。
   */
  language: string;
  /**
   * Canonical Shiki language id after applying built-in aliases, or `text`
   * when the language is unsupported by the fallback highlighter.
   *
   * 日本語
   * 組み込みの別名（alias）を適用した後の正規の Shiki 言語 id。フォールバックのハイライターが
   * 未対応の言語なら `text`。
   */
  resolvedLanguage: string;
  className?: string;
  code: string;
  /** True while the assistant message is still streaming partial content. （アシスタントのメッセージがまだ部分的な内容をストリーミング中の間 true） */
  isStreaming: boolean;
  /** True only when this block is the active unterminated tail fence. （このブロックが、閉じられていない末尾のコードフェンス（現在書き込み中）である場合だけ true） */
  isIncomplete: boolean;
  source: MarkdownContentSource;
  theme: WebShellTheme;
}

/**
 * Return a React node to replace the default code block rendering. Return
 * `null`, `undefined`, or `false` to decline and fall back to the built-in code
 * block renderer. Expensive renderers should defer parsing while
 * `info.isIncomplete` is true; `info.isStreaming` describes the surrounding
 * assistant message and may remain true after this block has closed.
 *
 * 日本語
 * 既定のコードブロック描画を置き換える React ノードを返す。`null`・`undefined`・`false` を
 * 返すと辞退となり、組み込みのコードブロック描画にフォールバックする。重い描画処理は
 * `info.isIncomplete` が true の間は解析を遅らせるべき。`info.isStreaming` は周囲の
 * アシスタントメッセージ全体の状態を表すので、このブロックが閉じた後も true のままのことがある。
 */
export type CodeBlockRenderer = (
  info: WebShellCodeBlockRenderInfo,
) => ReactNode | null | undefined;

export interface WebShellMarkdownChartCustomization {
  registry: ChartRendererRegistry;
  loadingLabel?: string;
  labels?: MarkdownChartLabelOverrides;
  onError?: MarkdownChartReactErrorHandler;
  chartClassName?: string;
  chartStyle?: CSSProperties;
}

export interface WebShellFootnote {
  readonly id: string;
  readonly number: number;
  readonly definitionMarkdown: string;
  readonly title?: string;
  readonly summary: string;
  readonly href?: string;
  readonly source?: string;
  readonly image?: string;
}

/** Synchronous, side-effect-free selection for a complete group of footnotes. （脚注グループ全体に対する、同期的で副作用のないアイコン選択） */
export type WebShellFootnoteIconResolver = (
  footnotes: readonly WebShellFootnote[],
) => WebShellIconSource | null | undefined;

export type WebShellSource =
  | { readonly type: 'source'; readonly source: SessionSource }
  | {
      readonly type: 'attachment';
      readonly attachment: DaemonSessionAttachmentReference;
    };

export interface WebShellSourceReference {
  readonly sessionId: string;
  readonly turnId: string;
  readonly sourceId: string;
}

export type WebShellSourceIconResolver = (
  sources: readonly WebShellSource[],
) => WebShellIconSource | null | undefined;

export interface WebShellFootnotePreviewInfo {
  readonly footnotes: readonly WebShellFootnote[];
  readonly footnote: WebShellFootnote;
  readonly index: number;
  readonly title: string;
  readonly sourceLabel: string;
  /** Place this Qwen-managed element in the layout without replacing its children. （Qwen が管理するこの要素を、子要素を置き換えずにレイアウト内へ配置すること） */
  readonly sourceLink: HTMLElement;
}

export interface WebShellFootnotePreviewHandle {
  update(info: WebShellFootnotePreviewInfo): void;
  dispose(): void;
}

/** Mounts current-page content only. Keep this synchronous function stable. （現在ページの内容だけをマウントする。この同期関数の参照は安定させること） */
export type WebShellFootnotePreviewMount = (
  container: HTMLElement,
  info: WebShellFootnotePreviewInfo,
) => WebShellFootnotePreviewHandle | null | undefined;

export interface WebShellMarkdownCustomization {
  getInlineFootnoteIcon?: WebShellFootnoteIconResolver;
  mountFootnotePreview?: WebShellFootnotePreviewMount;
  transformMarkdown?: (
    markdown: string,
    context: MarkdownRenderContext,
  ) => string;
  /**
   * Override Web Shell's built-in Markdown chart registry or its presentation
   * callbacks. The complete chart customization object must remain
   * referentially stable while a chart is mounted.
   *
   * 日本語
   * Web Shell 組み込みの Markdown チャートレジストリ、またはその表示用コールバックを上書きする。
   * チャートがマウントされている間、チャートのカスタマイズオブジェクト全体は参照が
   * 変わらない（referentially stable）ようにすること。
   */
  chart?: WebShellMarkdownChartCustomization;
  renderCodeBlock?: CodeBlockRenderer;
  /**
   * Custom markdown components override Web Shell's built-ins. In particular,
   * `components.code` replaces the default code renderer, so `renderCodeBlock`
   * will not be called for that source. Internal footnote references and
   * backreferences keep the built-in link behavior. Providing `components.sup`
   * disables footnote grouping.
   *
   * 日本語
   * 独自の Markdown コンポーネントは Web Shell の組み込みを上書きする。特に `components.code` は
   * 既定のコード描画を置き換えるので、その出所では `renderCodeBlock` は呼ばれない。内部の脚注参照と
   * 逆参照は組み込みのリンク動作を保つ。`components.sup` を指定すると脚注のグループ化が無効になる。
   */
  components?: Components;
  remarkPlugins?: Options['remarkPlugins'];
  rehypePlugins?: Options['rehypePlugins'];
}

export type MarkdownTableMode = 'basic' | 'advanced';

export type ToolHeaderKind =
  | 'agent'
  | 'ask'
  | 'edit'
  | 'fetch'
  | 'read'
  | 'shell'
  | 'todo'
  | 'write'
  | 'other';

export interface ToolHeaderExtraRenderInfo {
  kind: ToolHeaderKind;
  tool: ACPToolCall;
  displayName: string;
  description: string;
  elapsed: string;
  workspaceCwd?: string;
}

export type ToolHeaderExtraRenderer = (
  info: ToolHeaderExtraRenderInfo,
) => ReactNode;

export type WelcomeHeaderRenderer = (props: WelcomeHeaderProps) => ReactNode;
export type WelcomeFooterRenderer = (props: WelcomeHeaderProps) => ReactNode;

export type WebShellChatHeaderItem =
  | 'title'
  | 'environment'
  | 'rightPanel'
  | 'scheduledTasks'
  | 'artifacts'
  | 'tokenUsage'
  | 'contextUsage';

export interface WebShellChatHeaderOptions {
  /** Show the mobile-access QR entry in chat headers. Defaults to false. （チャットヘッダーにモバイルアクセス用 QR の入口を表示する。既定は false） */
  showMobileAccess?: boolean;
  /** Built-in header actions to show. Token and context usage are opt-in. （表示する組み込みヘッダー操作。トークン使用量とコンテキスト使用量はオプトイン） */
  items?: readonly WebShellChatHeaderItem[];
}

export type WebShellRightPanelItem =
  | 'files'
  | 'review'
  | 'sideTask'
  | 'terminal'
  | 'webPreview'
  | 'trajectory'
  | 'changeOverview';

export interface WebShellRightPanelOptions {
  /** Empty-state actions to show. Defaults to review and sideTask. （空状態で表示する操作。既定は review と sideTask） */
  items?: readonly WebShellRightPanelItem[];
}

export type WebShellEnvironmentPanelItem =
  | 'environment'
  | 'sources'
  | 'subagents'
  | 'backgroundTasks'
  | 'scheduledTasks'
  /** Legacy attachment-only view in the Sources section. （Sources セクション内の、添付だけを表示する旧来のビュー） */
  | 'attachments'
  | 'artifacts';

export interface WebShellEnvironmentPanelOptions {
  /**
   * Panel sections to show. Sources includes attachments; both keys render one
   * section. Omitting both keys does not disable the turn source footer or its
   * metadata loading.
   *
   * 日本語
   * 表示するパネルのセクション。Sources は添付を含み、両方のキーで 1 つのセクションを描画する。
   * 両方のキーを省略しても、ターンの出典フッターやそのメタデータ読み込みは無効にならない。
   */
  items?: readonly WebShellEnvironmentPanelItem[];
}

/** Context passed to the chat header renderer. （チャットヘッダーのレンダラーへ渡されるコンテキスト） */
export interface ChatHeaderRenderInfo {
  /** Current session id, if connected. （現在のセッション id（接続中の場合）） */
  sessionId?: string;
  /** Display name for the current session. （現在のセッションの表示名） */
  sessionName?: string;
  /** Workspace cwd for the current session. （現在のセッションのワークスペース cwd） */
  workspaceCwd?: string;
  /** Header actions enabled by the host. （ホストが有効にしたヘッダー操作） */
  items: readonly WebShellChatHeaderItem[];
  /** Whether the environment panel is currently open. （環境パネルが現在開いているか） */
  environmentPanelOpen: boolean;
  /** Whether the right extension panel is currently open. （右側の拡張パネルが現在開いているか） */
  rightPanelOpen: boolean;
  /** Opens or closes the environment panel. （環境パネルを開閉する） */
  onEnvironmentPanelOpenChange: (open: boolean) => void;
  /** Opens or closes the right extension panel. （右側の拡張パネルを開閉する） */
  onRightPanelOpenChange: (open: boolean) => void;
  /** Opens token usage for the current session, when available. （現在のセッションのトークン使用量を開く（利用可能な場合）） */
  onOpenTokenUsage?: () => void;
  /** Opens context usage for the current session, when available. （現在のセッションのコンテキスト使用量を開く（利用可能な場合）） */
  onOpenContextUsage?: () => void;
  /**
   * Number of session artifacts. Published together with `onOpenArtifacts`
   * only when the artifacts list tab can actually be opened or closed, so a
   * count never appears without a way to act on it: either there are artifacts
   * to reveal, or the artifacts list tab is the active right-panel tab and the
   * entry serves as its close affordance.
   *
   * 日本語
   * セッションの成果物（artifact）数。`onOpenArtifacts` と一緒に、成果物一覧タブを実際に開閉
   * できるときだけ公開される。これにより、操作手段のない件数だけが表示されることはない:
   * 表示するのは、見せる成果物があるか、成果物一覧タブが右パネルのアクティブなタブで、
   * この入口が閉じるボタンとして機能する場合のどちらか。
   */
  artifactCount?: number;
  /**
   * Toggles the right panel's artifacts list tab, when available. Opening
   * reveals the session's artifacts; clicking again closes the right panel.
   *
   * 日本語
   * 右パネルの成果物一覧タブを切り替える（利用可能な場合）。開くとセッションの成果物が表示され、
   * もう一度クリックすると右パネルが閉じる。
   */
  onOpenArtifacts?: () => void;
  /**
   * Whether the artifacts list tab is the active right-panel tab. With zero
   * artifacts the entry renders only in that case (as the close affordance),
   * not while unrelated right-panel tabs are open.
   *
   * 日本語
   * 成果物一覧タブが右パネルのアクティブなタブかどうか。成果物が 0 件のときは、その場合に限って
   * （閉じるボタンとして）入口が描画され、無関係な右パネルのタブが開いている間は描画されない。
   */
  artifactsTabActive?: boolean;
  /** Scheduled tasks belonging to this session, including paused entries. （このセッションに属するスケジュールタスク数（一時停止中を含む）） */
  scheduledTaskCount?: number;
  /** Scheduled tasks in this session that can still fire. （このセッションでまだ起動しうるスケジュールタスク数） */
  scheduledTaskActiveCount?: number;
  /** Earliest next fire time among active session tasks. （アクティブなセッションタスクのうち最も早い次回起動時刻） */
  scheduledTaskNextRunAt?: number | null;
  /** Opens this session's scheduled-tasks section when the host includes it. （ホストが含めている場合、このセッションのスケジュールタスク欄を開く） */
  onOpenScheduledTasks?: () => void;
  /** Opens Settings deep-linked to Local Control (Daemon category). （Local Control（Daemon カテゴリ）へ直接遷移した状態で設定画面を開く） */
  onOpenLocalControlSettings?: () => void;
}

/**
 * Replaces the complete persistent chat header. Only rendered when a session
 * is active (not in the welcome/empty state).
 *
 * 日本語
 * 永続的なチャットヘッダー全体を置き換える。セッションがアクティブなとき
 * （ウェルカム/空の状態ではないとき）だけ描画される。
 */
export type ChatHeaderRenderer = (info: ChatHeaderRenderInfo) => ReactNode;

export interface UserMessageContentRenderInfo {
  content: string;
  images?: readonly { data: string; mimeType: string }[];
  files?: readonly {
    name: string;
    mimeType: string;
    data?: Blob;
    text?: string;
    attachmentId?: string;
  }[];
  inputAnnotations?: readonly DaemonInputAnnotation[];
}

export interface WebShellPreparedSubmit {
  prompt: string;
  inputAnnotations?: readonly DaemonInputAnnotation[];
}

export interface WebShellSubmitSnapshot {
  sessionId?: string;
  prompt: string;
  inputAnnotations: readonly DaemonInputAnnotation[];
  source?: 'mcp-app';
}

export type UserMessageContentRenderer = (
  info: UserMessageContentRenderInfo,
) => ReactNode;

export interface WebShellBottomStatusItem {
  id: string;
  label: ReactNode;
  title?: string;
  ariaLabel?: string;
  onClick?: () => void;
}

export type WebShellIconSource = string;

export interface WebShellAssistantMessageInfo {
  id: string;
  content: string;
  isStreaming?: boolean;
  timestamp?: number;
}

export type WebShellAssistantTurnOutcome = 'completed' | 'cancelled' | 'failed';

export interface WebShellAssistantTurnSettledEvent {
  sessionId: string;
  /** Daemon terminal prompt identifier and stable host idempotency key. （daemon のプロンプト終了識別子であり、ホスト側の冪等性キーとしても安定して使える） */
  promptId: string;
  outcome: WebShellAssistantTurnOutcome;
  /** Daemon terminal reason. Present for completed and cancelled turns. （daemon の終了理由。completed と cancelled のターンで存在する） */
  stopReason?: string;
  /** Final visible assistant message when retained in the mounted transcript. （マウント中の transcript に残っている場合の、最終的に表示されたアシスタントメッセージ） */
  message?: WebShellAssistantMessageInfo;
  error?: {
    message: string;
    code?: string;
  };
}

export interface WebShellAssistantTurnFooterRenderInfo {
  /** User-message id for the head of the completed turn. （完了したターンの先頭にあるユーザーメッセージの id） */
  turnId: string;
  message: WebShellAssistantMessageInfo;
}

export type WebShellSessionArtifactsChangeReason = 'restore' | 'change';

export interface WebShellSessionArtifactsChange {
  reason: WebShellSessionArtifactsChangeReason;
  sessionId: string;
  sequence: number;
  artifacts: readonly DaemonSessionArtifact[];
  artifactsByTurn: ReadonlyMap<string, readonly DaemonSessionArtifact[]>;
}

export type AssistantTurnFooterRenderer = (
  info: WebShellAssistantTurnFooterRenderInfo,
) => ReactNode | null | undefined;

export type WebShellAssistantFeedbackRating = 'up' | 'down';

/** The prompt that started a marked turn. （評価マークが付いたターンを開始したプロンプト） */
export interface WebShellAssistantFeedbackUserMessage {
  /**
   * The prompt's most recent characters, or a placeholder naming what the
   * prompt carried when it had no text at all.
   *
   * 日本語
   * プロンプトの末尾の文字列。テキストがまったく無かった場合は、プロンプトが何を含んでいたかを
   * 示すプレースホルダー。
   */
  text: string;
  /** Wall-clock epoch ms of the prompt, when the transcript knows it. （プロンプトの実時間（エポックミリ秒）。transcript が把握している場合） */
  timestamp?: number;
}

export interface WebShellAssistantFeedbackInfo {
  /** The new mark; `null` when the user cleared it by clicking the lit icon. （新しい評価。点灯中のアイコンをクリックして解除した場合は `null`） */
  rating: WebShellAssistantFeedbackRating | null;
  /** The mark the turn carried before this change, when there was one. （この変更前にターンに付いていた評価（あった場合）） */
  previousRating?: WebShellAssistantFeedbackRating;
  /** The session the marked turn belongs to. （評価されたターンが属するセッション） */
  sessionId?: string;
  /**
   * Admitted prompt id of the marked turn. This is the daemon's own per-turn
   * identity: unlike a transcript block id it survives a reload, and it is
   * what the daemon addresses a turn by (`/session/:id/turns/:promptId`).
   *
   * 日本語
   * 評価されたターンの受理済みプロンプト id。daemon 自身のターンごとの識別子であり、
   * transcript のブロック id と違ってリロード後も残る。daemon がターンを指定する際にも
   * これを使う（`/session/:id/turns/:promptId`）。
   */
  promptId: string;
  /** The prompt that started the marked turn. （評価されたターンを開始したプロンプト） */
  userMessage: WebShellAssistantFeedbackUserMessage;
}

export type AssistantFeedbackHandler = (
  info: WebShellAssistantFeedbackInfo,
) => void;

export interface WebShellAssistantFeedbackOptions {
  /** Passing the object shows the icons; `false` hides them again. （オブジェクトを渡すとアイコンが表示され、`false` で再び非表示になる） */
  enabled?: boolean;
  /**
   * Notified after every change, including clearing a mark. This is a
   * notification, not a gate: the icon is already lit (or dark) when it runs,
   * and neither a throw nor a later rejection changes that.
   *
   * 日本語
   * 解除を含め、変更のたびに通知される。これはゲート（可否判定）ではなく通知である:
   * 呼ばれた時点でアイコンは既に点灯（または消灯）しており、例外を投げても後で Promise が
   * reject しても、その状態は変わらない。
   */
  onRate?: AssistantFeedbackHandler;
}

/** Return custom artifact artwork, or null/undefined/false for the built-in icon. （独自の成果物（artifact）画像を返す。null/undefined/false なら組み込みアイコンを使う） */
export type ArtifactImageRenderer = (
  artifact: DaemonSessionArtifact,
) => ReactNode | null | undefined;

export interface WebShellArtifactCustomization {
  renderImage?: ArtifactImageRenderer;
}

export type WebShellBuiltinComposerTagKind =
  | 'extension'
  | 'mcp'
  | 'file'
  | 'skill';

// 【補足】`(string & {})` は「任意の文字列も受け付けるが、エディター補完では組み込みの
// リテラル候補も表示させる」ための TypeScript の定番テクニック（単なる string だとリテラル候補が消える）。
export type WebShellComposerTagKind =
  | WebShellBuiltinComposerTagKind
  | (string & {});

export type WebShellComposerTagIconMap = Readonly<Record<string, string>>;

export interface WebShellComposerTag {
  id: string;
  label?: string;
  value?: string;
  removable?: boolean;
  kind?: WebShellComposerTagKind;
  icon?: WebShellIconSource;
  metadata?: unknown;
  serialized?: string;
}

export type WebShellComposerTagPlacementContext = 'composer' | 'user-message';

export interface WebShellComposerTagRenderInfo {
  tag: WebShellComposerTag;
  placement: WebShellComposerTagPlacementContext;
  readonly: boolean;
  anchorRect?: DOMRectReadOnly;
}

/**
 * Custom composer tag content. Inline composer tags are mounted from
 * CodeMirror-managed React roots, so JSX returned for inline tags must not
 * depend on React context from the surrounding app tree.
 *
 * 日本語
 * 独自のコンポーザータグの内容。インラインのコンポーザータグは CodeMirror が管理する
 * React ルートからマウントされるため、インラインタグ用に返す JSX は周囲のアプリツリーの
 * React コンテキストに依存してはならない。
 */
export type ComposerTagRenderer = (
  info: WebShellComposerTagRenderInfo,
) => ReactNode | null | undefined;

export type ComposerTagClickHandler = (
  info: WebShellComposerTagRenderInfo,
) => void;

export type WebShellUserMessagePart =
  | { type: 'text'; text: string }
  | {
      type: 'tag';
      tag: WebShellComposerTag;
      sourceRange?: readonly [number, number];
    };

export type UserMessageContentParser = (
  content: string,
) => readonly WebShellUserMessagePart[] | undefined | null;

export type WebShellComposerTagPlacement = 'top' | 'inline';

export interface WebShellComposerTagOptions {
  placement?: WebShellComposerTagPlacement;
  /**
   * Inline placement only: insert at the caret (default, synchronous user
   * gestures) or append after the document end (asynchronous producers,
   * which must not interrupt typing or steal focus).
   *
   * 日本語
   * インライン配置のときだけ有効: キャレット位置に挿入する（既定。同期的なユーザー操作向け）か、
   * ドキュメント末尾に追加する（非同期の生成元向け。入力を妨げたりフォーカスを奪ったりしてはならない）。
   */
  position?: 'caret' | 'end';
}

export interface WebShellComposerTextOptions {
  mode?: 'append' | 'replace';
}

export interface WebShellComposerInput {
  text?: string;
  tags?: readonly WebShellComposerTag[];
  tagPlacement?: WebShellComposerTagPlacement;
  clearAttachments?: boolean;
  submit?: boolean;
}

export interface WebShellAtItem {
  id: string;
  label: string;
  subtitle?: string;
  description?: string;
  detail?: string;
  icon?: WebShellIconSource;
  iconMode?: 'mask' | 'image';
  iconColor?: string;
  iconSpin?: boolean;
  iconTooltip?: string;
  insertText?: string;
  composerTag?: WebShellComposerTag;
  /**
   * Makes the item an action instead of a reference: choosing it removes the
   * typed `@query` and calls this, inserting nothing.
   *
   * 日本語
   * この項目を「参照」ではなく「操作」にする: 選択すると入力済みの `@query` を取り除いてこれを
   * 呼び出し、何も挿入しない。
   */
  onSelect?: () => void;
}

export type WebShellBuiltinAtProviderId =
  | 'files'
  | 'extensions'
  | 'mcp-resources';

export type WebShellBuiltinAtProvidersConfig =
  | boolean
  | readonly WebShellBuiltinAtProviderId[]
  | {
      enabled?: boolean;
      include?: readonly WebShellBuiltinAtProviderId[];
      exclude?: readonly WebShellBuiltinAtProviderId[];
    };

export interface WebShellAtProviderTab {
  id: string;
  label: ReactNode;
  textValue?: string;
  disabled?: boolean;
}

export interface WebShellAtItemRenderInfo {
  item: WebShellAtItem;
  provider: WebShellAtProvider;
  selected: boolean;
}

export type WebShellAtItemRenderer = (
  info: WebShellAtItemRenderInfo,
) => ReactNode | null | undefined;

export interface WebShellAtProvider {
  id: string;
  label: ReactNode;
  textValue?: string;
  description?: string;
  order?: number;
  tabs?: readonly WebShellAtProviderTab[];
  renderItem?: WebShellAtItemRenderer;
  /**
   * Claims a typed `@query` that names no category, so it searches this
   * provider instead of falling back to files.
   *
   * 日本語
   * カテゴリ名を含まない入力済みの `@query` を引き受け、ファイル検索へフォールバックする代わりに
   * このプロバイダーで検索させる。
   */
  claimsTypedQuery?(query: string): boolean;
  search(params: {
    query: string;
    signal: AbortSignal;
    tabId?: string;
  }): Promise<readonly WebShellAtItem[]>;
}

export interface WebShellComposerApi {
  focus?(): void;
  insertText(text: string, options?: WebShellComposerTextOptions): void;
  setText(text: string): void;
  /** Saves the current nonblank prompt text to Input history without sending it. （現在の空でないプロンプト文字列を、送信せずに入力履歴へ保存する） */
  saveCurrentDraftToHistory(): void;
  addTags(
    tags: readonly WebShellComposerTag[],
    options?: WebShellComposerTagOptions,
  ): void;
  removeTag(id: string): void;
  /** Clears text and/or top tags. Inline tags are part of the editor text. （テキストと上部タグの一方または両方を消去する。インラインタグはエディターのテキストの一部として扱われる） */
  clear(options?: { text?: boolean; tags?: boolean }): void;
  submit(input?: WebShellComposerInput): void;
}

export interface WebShellComposerToolbarRenderInfo {
  disabled: boolean;
  isRunning: boolean;
  currentMode: string;
  currentModel: string;
  sessionName?: string;
}

export type WebShellComposerToolbarStartRenderInfo =
  WebShellComposerToolbarRenderInfo;

export type WebShellComposerToolbarRightRenderInfo =
  WebShellComposerToolbarRenderInfo;

export type ComposerToolbarStartRenderer =
  ComponentType<WebShellComposerToolbarStartRenderInfo>;

export type ComposerToolbarEndRenderer =
  ComponentType<WebShellComposerToolbarRenderInfo>;

export type ComposerToolbarRightRenderer =
  ComponentType<WebShellComposerToolbarRightRenderInfo>;

export type ComposerHeaderRenderer =
  ComponentType<WebShellComposerToolbarRenderInfo>;

export type ComposerFooterRenderer =
  ComponentType<WebShellComposerToolbarRenderInfo>;

// ---- Background task info (public type for footer renderer) ----
// ---- バックグラウンドタスク情報（フッターレンダラー向けの公開型） ----
// 【補足】WebShellTaskInfo は kind フィールドで判別する判別可能ユニオン（discriminated union）。
// `if (task.kind === 'shell')` と書くと TypeScript がその分岐内で WebShellShellTask に型を絞り込む
// （Java の instanceof + キャストを型システムが自動でやってくれるイメージ）。

interface WebShellTaskBase {
  id: string;
  label: string;
  description: string;
  runtimeMs: number;
  startTime: number;
  endTime?: number;
  error?: string;
}

export interface WebShellAgentTask extends WebShellTaskBase {
  kind: 'agent';
  status: 'running' | 'paused' | 'completed' | 'failed' | 'cancelled';
  subagentType?: string;
  isBackgrounded: boolean;
  prompt?: string;
}

export interface WebShellShellTask extends WebShellTaskBase {
  kind: 'shell';
  status: 'running' | 'completed' | 'failed' | 'cancelled';
  command: string;
  cwd: string;
  pid?: number;
  exitCode?: number;
}

export interface WebShellMonitorTask extends WebShellTaskBase {
  kind: 'monitor';
  status: 'running' | 'completed' | 'failed' | 'cancelled';
  command: string;
  pid?: number;
  exitCode?: number;
}

export interface WebShellWorkflowTask extends WebShellTaskBase {
  kind: 'workflow';
  status:
    | 'running'
    | 'pausing'
    | 'paused'
    | 'completed'
    | 'failed'
    | 'cancelled';
  currentPhase?: string;
  agentsDispatched: number;
  agentsCompleted: number;
  tokensSpent: number;
  tokenBudgetTotal?: number;
}

export type WebShellTaskInfo =
  | WebShellAgentTask
  | WebShellShellTask
  | WebShellMonitorTask
  | WebShellWorkflowTask;

// ---- Model info (public type for footer renderer) ----
// ---- モデル情報（フッターレンダラー向けの公開型） ----

export interface WebShellModelInfo {
  id: string;
  label?: string;
  contextWindow?: number;
}

// ---- Skill info (public type for footer renderer) ----
// ---- スキル情報（フッターレンダラー向けの公開型） ----

export interface WebShellSkillInfo {
  name: string;
  description: string;
}

// ---- Footer renderer ----
// ---- フッターレンダラー ----

export interface WebShellFooterRenderInfo {
  connected: boolean;
  mode: string;
  model: string;
  streamingState: DaemonStreamingState;
  contextUsageRatio: number;
  /** Canonical daemon-owned Goal state for the active session. （アクティブなセッションについて daemon が保持する正規の Goal 状態） */
  goalSnapshot: GoalSnapshotV2 | null;
  /** @deprecated Prefer goalSnapshot. （goalSnapshot を使うこと） */
  activeGoal: { condition: string; setAt: number } | null;
  tasks: readonly WebShellTaskInfo[];
  availableModes: readonly string[];
  availableModels: readonly WebShellModelInfo[];
  skills: readonly WebShellSkillInfo[];

  onSelectMode: (mode: string) => void;
  onSelectModel: (model: string) => void;
}

export type FooterRenderer = ComponentType<WebShellFooterRenderInfo>;

// ---- Loading phrases (deprecated) ----
// ---- ローディング文言（非推奨） ----

/**
 * @deprecated Rotating loading phrases have been removed; this resolver type is
 * retained only for backwards compatibility and is ignored at runtime.
 *
 * 日本語
 * 回転表示するローディング文言は削除された。このリゾルバー型は後方互換のためだけに残されており、
 * 実行時には無視される。
 */
export type LoadingPhrasesResolver = (
  language: string,
) => readonly string[] | undefined | null;

// 【補足】ホストが渡すカスタマイズ設定の本体。すべて省略可能（?:）で、省略時は Web Shell の
// 組み込み挙動になる。JSDoc の無い項目も、名前の render*/on*/*Enabled の慣例どおり
// 「描画差し替え関数 / イベントハンドラー / 機能フラグ」として各コンポーネントで参照される。
export interface WebShellCustomization {
  modelPicker?: WebShellModelPickerOptions;
  onRefreshModels?: Parameters<DaemonSessionActions['refreshModels']>[0];
  allowedApprovalModes?: readonly WebShellApprovalMode[];
  filterArtifact?: ArtifactFilter;
  artifact?: WebShellArtifactCustomization;
  /** Host-specific label for the Ask User Question free-text choice. （「ユーザーへの質問（Ask User Question）」の自由記述選択肢に表示するホスト固有のラベル） */
  askUserFreeTextLabel?: string;
  renderToolHeaderExtra?: ToolHeaderExtraRenderer;
  /**
   * 与普通会话对齐 Managed 对话区文案与能力提示口径。默认 false 保持独立版行为。
   *
   * 宿主已有自己的外壳与能力表达：控件不可用即灰掉，不额外解释。
   * 置 true 后 Managed 会：
   * - placeholder 改用与普通会话相同的解析口径
   *   （`composerPlaceholders?.[state] ?? t(getComposerPlaceholderKey(state))`，
   *   进行中的会话同样按 processing 态对齐，而不是停在 managed 队列提示）
   * - 不再渲染「模型已固定 / 审批模式已固定 / 请新建任务后发送」这类解释文案
   *   （能力仍由后端 capabilities 决定并静默禁用，不放宽任何限制）
   *
   * 日本語
   * Managed の会話エリアの文言と機能説明の方針を、通常セッションに揃える。既定の false では
   * 独立版の挙動を保つ。
   * ホストは独自の外枠と機能表現を持っている: 使えないコントロールはグレーアウトするだけで、
   * 追加の説明はしない。true にすると Managed は次のようになる:
   * - placeholder を通常セッションと同じ解決方法にする
   *   （`composerPlaceholders?.[state] ?? t(getComposerPlaceholderKey(state))`。進行中のセッションも
   *   managed のキュー案内で止まらず、processing 状態に揃える）
   * - 「モデルは固定 / 承認モードは固定 / 新しいタスクを作ってから送信して」といった説明文を
   *   描画しない（機能可否は引き続きバックエンドの capabilities で決まり、黙って無効化される。
   *   制限を緩めることはない）
   */
  alignManagedChatWithHost?: boolean;
  /**
   * Show the managed session header (title / workspace / phase badge). Defaults to true.
   * 宿主外壳已展示会话身份（如宿主侧栏）时置 false，避免对话区重复一遍。
   *
   * 日本語
   * Managed セッションのヘッダー（タイトル / ワークスペース / フェーズバッジ）を表示する。既定は true。
   * ホストの外枠が既にセッションの身元を表示している（例: ホスト側のサイドバー）場合は false にして、
   * 会話エリアで重複表示しないようにする。
   */
  showManagedSessionHeader?: boolean;
  /**
   * Host welcome slots. Managed surfaces (the managed session empty state and
   * the workspace-binding creation screen) invoke the same renderers but can
   * only supply a workspace-relative `cwd`, no daemon `version`, and no
   * `hideTips` flag — renderers that branch on those fields must tolerate the
   * managed shape (see `WelcomeHeaderProps`).
   *
   * 日本語
   * ホスト用のウェルカム表示スロット。Managed の画面（managed セッションの空状態と、ワークスペース
   * 紐付けの作成画面）も同じレンダラーを呼ぶが、渡せるのはワークスペース相対の `cwd` だけで、
   * daemon の `version` も `hideTips` フラグもない。これらのフィールドで分岐するレンダラーは
   * managed 側の形にも耐えられる必要がある（`WelcomeHeaderProps` を参照）。
   */
  renderWelcomeHeader?: WelcomeHeaderRenderer;
  renderWelcomeFooter?: WelcomeFooterRenderer;
  parseUserMessageContent?: UserMessageContentParser;
  renderUserMessageContent?: UserMessageContentRenderer;
  composerTagIcons?: WebShellComposerTagIconMap;
  composerVariant?: 'default' | 'simple';
  composerGlowEnabled?: boolean;
  /**
   * Built-in / host @ mention providers. Split-view panes share this context
   * so they match the main composer without ChatPane prop drilling.
   *
   * 日本語
   * 組み込み / ホストの @ メンションプロバイダー。分割表示のペインもこのコンテキストを共有するので、
   * ChatPane で props を延々と受け渡す（prop drilling）ことなくメインのコンポーザーと一致する。
   */
  builtinAtProviders?: WebShellBuiltinAtProvidersConfig;
  atProviders?: readonly WebShellAtProvider[];
  renderComposerTag?: ComposerTagRenderer;
  renderComposerTagTooltip?: ComposerTagRenderer;
  onComposerTagClick?: ComposerTagClickHandler;
  renderAssistantTurnFooter?: AssistantTurnFooterRenderer;
  /**
   * Main-composer copy by semantic state, mirrored for the managed composer
   * when `alignManagedChatWithHost` is on. Omitted or blank entries retain the
   * localized default for that state.
   *
   * 日本語
   * 意味的な状態ごとのメインコンポーザーの文言。`alignManagedChatWithHost` が有効なときは
   * managed コンポーザーにも反映される。省略または空文字の項目は、その状態のローカライズ済み
   * 既定文言のままになる。
   */
  composerPlaceholders?: Readonly<
    Partial<Record<ComposerPlaceholderState, string>>
  >;
  /**
   * Satisfied / not-satisfied marks on each completed assistant turn. Omit the
   * object to leave Web Shell's answer footer unchanged.
   *
   * 日本語
   * 完了した各アシスタントターンに付ける「満足 / 不満足」の評価マーク。オブジェクトを省略すると
   * Web Shell の回答フッターは変わらない。
   */
  assistantFeedback?: WebShellAssistantFeedbackOptions;
  getAssistantSourcesIcon?: WebShellSourceIconResolver;
  sourceReferences?: readonly WebShellSourceReference[];
  renderComposerToolbarStart?: ComposerToolbarStartRenderer;
  renderComposerToolbarEnd?: ComposerToolbarEndRenderer;
  renderComposerToolbarRight?: ComposerToolbarRightRenderer;
  /**
   * The host already renders its own add ("+") entry in
   * `renderComposerToolbarStart`. Hides the built-in composer AddMenu in the
   * main, split-pane, and managed composers, and the touch composer's
   * commands trigger (slash icon, "All commands" label), so the two entries
   * do not sit side by side.
   *
   * Workflow loses its menu entry with the menu, so the default-variant
   * toolbar carries a switch for it instead. That switch drives both
   * directions and is disabled only while the host reports no usable state
   * (unbound, syncing, unknown, a pending write, no change handler, or
   * unavailable with nothing requested); when Workflow is requested but
   * currently unavailable, the switch stays enabled so the preference can
   * still be turned off.
   *
   * `composerVariant: 'simple'` does not render the composer toolbar leading
   * area where this switch lives — the host's own
   * `renderComposerToolbarStart` is skipped there as well — so that variant
   * has no Workflow fallback, and setting this flag only takes its built-in
   * menu away. The flag is meant for the default variant.
   *
   * Unlike leaving `addMenu` out of `composerToolbarActions`, which only
   * reaches the main composer, this flag applies to every composer's
   * built-in menu.
   *
   * 日本語
   * ホストが `renderComposerToolbarStart` で独自の追加（"+"）入口を既に描画している場合に使う。
   * メイン・分割ペイン・managed の各コンポーザーで組み込みの AddMenu を隠し、タッチ用コンポーザーの
   * コマンド起動部（スラッシュアイコン、「All commands」ラベル）も隠して、2 つの入口が並ばないようにする。
   *
   * Workflow はメニューと一緒にその入口を失うので、default バリアントのツールバーには代わりに
   * スイッチが置かれる。そのスイッチはオン/オフ両方向を操作でき、ホストが使える状態を報告して
   * いない間（未バインド、同期中、不明、書き込み保留中、変更ハンドラーなし、または何も要求されて
   * いない利用不可状態）だけ無効になる。Workflow が要求されているが現在利用不可の場合は、
   * 設定をオフにできるようスイッチは有効のまま。
   *
   * `composerVariant: 'simple'` はこのスイッチがあるツールバー先頭領域を描画しない（ホストの
   * `renderComposerToolbarStart` もそこでは呼ばれない）ので、そのバリアントには Workflow の代替が
   * なく、このフラグは組み込みメニューを取り除くだけになる。このフラグは default バリアント向け。
   *
   * `composerToolbarActions` から `addMenu` を外す方法はメインのコンポーザーにしか効かないが、
   * このフラグはすべてのコンポーザーの組み込みメニューに適用される。
   */
  hostOwnsAddMenu?: boolean;
  renderComposerHeader?: ComposerHeaderRenderer;
  renderComposerFooter?: ComposerFooterRenderer;
  renderFooter?: FooterRenderer;
  compactThinking?: boolean;
  hostOwnsEditDiffPreview?: boolean;
  /**
   * The embedding host claims right-panel open requests and may render artifact
   * previews itself. Managed-storage artifacts have no content in the default
   * panel (metadata only), so the card only promises Preview for them when this
   * is set; otherwise it keeps the generic Open.
   *
   * 日本語
   * 埋め込み先ホストが右パネルを開く要求を引き受け、成果物のプレビューを自前で描画する場合がある。
   * managed ストレージの成果物は既定パネルに内容がない（メタデータのみ）ので、これが設定されている
   * ときだけカードは「プレビュー」を提示する。そうでなければ汎用の「開く」のままにする。
   */
  hostOwnsArtifactPreview?: boolean;
  /**
   * Auto-collapse each completed turn's intermediate steps (thinking, tool
   * calls, mid-turn assistant text) behind a toggle on the prompt row, leaving
   * just the prompt and the final answer. The active turn always stays
   * expanded. Defaults to enabled when unset.
   *
   * 日本語
   * 完了した各ターンの途中経過（思考、ツール呼び出し、ターン途中のアシスタントテキスト）を、
   * プロンプト行の切り替えボタンの裏へ自動で折りたたみ、プロンプトと最終回答だけを残す。
   * 実行中のターンは常に展開されたまま。未設定なら有効。
   */
  collapseCompletedTurns?: boolean;
  overscan?: number;
  markdownTableMode?: MarkdownTableMode;
  markdown?: WebShellMarkdownCustomization;
  /**
   * @deprecated Rotating loading phrases have been removed; this option is ignored.
   *
   * 日本語
   * 回転表示するローディング文言は削除された。このオプションは無視される。
   */
  loadingPhrases?: LoadingPhrasesResolver;
  /**
   * Controls composer uploads (drag-and-drop and the @ panel upload item)
   * and Files tree drag-and-drop uploads. Does not disable attachments.
   * Works alongside the daemon's
   * `workspace_file_upload` capability, not instead of it: setting `false`
   * force-disables upload even when the daemon advertises the capability,
   * while `true`/omitted still requires the capability (and the workspace
   * trust / qualified-route safety checks) to be satisfied.
   *
   * 日本語
   * コンポーザーのアップロード（ドラッグ＆ドロップと @ パネルのアップロード項目）と、Files ツリーへの
   * ドラッグ＆ドロップによるアップロードを制御する。添付は無効にしない。daemon の
   * `workspace_file_upload` capability を置き換えるのではなく併用する: `false` にすると daemon が
   * capability を広告していても強制的にアップロードを無効にし、`true` または省略時は引き続き
   * capability（およびワークスペース信頼 / qualified route の安全性チェック）を満たす必要がある。
   */
  fileUploadEnabled?: boolean;
  /** Preferred file-drop destination. Omitted: ask only when both are available.
   * If the preference is unavailable, use the sole available destination.
   *
   * 日本語
   * ファイルをドロップしたときの優先先。省略時は、両方が利用可能な場合だけユーザーに尋ねる。
   * 優先先が利用不可なら、利用可能な唯一の先を使う。
   */
  fileDropAction?: 'upload' | 'attach';
  /**
   * Directory that composer-dropped files upload into, **relative to the
   * workspace root**. Use a relative path WITHOUT a leading `/` — e.g.
   * `'uploads'`, `'uploads/images'`, or omit it to upload into the
   * workspace root (the default). A leading-slash path like `'/uploads'`
   * is rejected by the daemon as outside the workspace. The directory
   * (including intermediate components) is created automatically on upload
   * when it does not exist. Files tree drops use the explicit tree destination
   * instead of this setting.
   *
   * 日本語
   * コンポーザーにドロップしたファイルのアップロード先ディレクトリ。**ワークスペースルートからの
   * 相対パス**で指定する。先頭に `/` を付けないこと（例: `'uploads'`、`'uploads/images'`。省略すると
   * ワークスペースルート＝既定へアップロード）。`'/uploads'` のような先頭スラッシュ付きのパスは
   * ワークスペース外として daemon に拒否される。ディレクトリ（途中の階層を含む）が存在しなければ
   * アップロード時に自動作成される。Files ツリーへのドロップはこの設定ではなく、ツリー上で明示した
   * 宛先を使う。
   */
  fileUploadDirectory?: string;
}

// 【補足】カスタマイズを配布する React コンテキスト。既定値は空オブジェクトなので、Provider の
// 外で useWebShellCustomization() を呼んでも全項目 undefined（＝組み込み挙動）になる。
// Provider は ./App.tsx や ./components/WebShellTranscript.tsx で value={customization} として配置される。
const WebShellCustomizationContext = createContext<WebShellCustomization>({});

export const WebShellCustomizationProvider =
  WebShellCustomizationContext.Provider;

export function useWebShellCustomization(): WebShellCustomization {
  return useContext(WebShellCustomizationContext);
}
