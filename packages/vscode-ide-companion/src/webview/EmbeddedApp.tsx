/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: VS Code 拡張（qwen-code-vscode-ide-companion）のサイドバー/パネルに
// 埋め込まれる Webview のルート React コンポーネント EmbeddedApp を定義する。
// - チャット UI 本体は共通パッケージ @qwen-code/web-shell の WebShellWithProviders を使い、
//   デーモン（`qwen serve` 相当の HTTP サーバー）に @qwen-code/sdk/daemon の DaemonClient で接続する。
// - このファイルは「VS Code ならではの外枠（chrome）」を担当する: ヘッダー（セッション名・履歴・新規作成）、
//   未ログイン時のオンボーディング、サブスクリプションログイン、アクティブなエディタファイルの添付、
//   権限確認時の差分（diff）を VS Code のエディタで開く連携、コピー用コンテキストメニュー、メッセージ編集（rewind）など。
// - 拡張ホスト（Node.js 側、webview/providers/WebViewProvider.ts）とは window.postMessage /
//   vscode.postMessage で JSON メッセージをやり取りする。Webview はブラウザ相当のサンドボックスなので、
//   ファイルを開く・クリップボード・認証などの操作はすべてメッセージで拡張ホストに依頼する。
// - 起動元: webview/index.tsx がこのコンポーネントを描画する。テストは EmbeddedApp.test.tsx。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import {
  WebShellWithProviders,
  QwenSubscriptionPanel,
  type ComposerToolbarAction,
  type TurnOutputOpenRequest,
  type WebShellApi,
  type WebShellComposerApi,
  type WebShellTheme,
} from '@qwen-code/web-shell';
import {
  DaemonClient,
  DaemonHttpError,
  findDaemonRewindUserBlock,
  isDaemonRewindUserBlock,
  type DaemonSessionSummary,
  type DaemonTranscriptBlock,
} from '@qwen-code/sdk/daemon';
import { ChevronDown, FileText, LoaderCircle, Plus, X } from 'lucide-react';
import { useVSCode } from './hooks/useVSCode.js';
import { QwenOnboarding } from './components/QwenOnboarding.js';
import { SessionHistoryDropdown } from './components/SessionHistoryDropdown.js';
import {
  createChromeStrings,
  readLanguage,
  type ChromeStrings,
} from './strings.js';
import { VSCODE_SESSION_SOURCE_TYPE } from './sessionSource.js';
import {
  findBlockByRowKey,
  findLastAssistantText,
  formatBlocksForCopyAll,
  getBlockCopyText,
} from './utils/copyTranscript.js';
import { resolveFileLinkFromAnchor } from './utils/fileLinks.js';
import { isDiscontinuedModel } from './utils/discontinuedModel.js';

// 【補足】セッション切り替え/新規作成の待ち時間の上限（15 秒）と、切り替え中オーバーレイの最低表示時間（120ms）。
// 最低表示時間は、一瞬だけ表示されてチラつくのを避けるため。`15_000` の `_` は数値の区切り（Java と同じ）。
const SESSION_SWITCH_TIMEOUT_MS = 15_000;
const SESSION_SWITCH_MIN_VISIBLE_MS = 120;

/** Longest an edit submit waits for the rewind to land in the transcript. （メッセージ編集の送信時に、巻き戻し（rewind）が会話ログに反映されるのを待つ最大時間） */
/** Longest an edit submit waits for the rewind to land in the transcript. */
const REWIND_APPLIED_TIMEOUT_MS = 2_000;

/**
 * Conversational user turns — the blocks a rewind indexes against.
 * `mid_turn_message_injected` renders as `role: 'system'`, so the web shell's
 * ordinal never numbers it; counting it here shifts every later index.
 *
 * 日本語
 * 会話上のユーザーターン、つまり巻き戻し（rewind）がインデックス計算の対象とするブロック。
 * `mid_turn_message_injected`（ターン途中で差し込まれたメッセージ）は `role: 'system'` として
 * 描画されるので web shell の通し番号には数えられない。ここでそれを数えてしまうと、
 * それ以降のインデックスがすべてずれる。
 * 【補足】判定自体は SDK の isDaemonRewindUserBlock（packages/sdk-typescript/src/daemon/ui/transcript.ts）に委譲している。
 */
function isEditableUserBlock(
  block: DaemonTranscriptBlock | undefined,
): boolean {
  return isDaemonRewindUserBlock(block);
}

function countEditableUserTurns(
  blocks: readonly DaemonTranscriptBlock[],
): number {
  return blocks.filter(isEditableUserBlock).length;
}

// 【補足】巻き戻し（rewind）が会話ログに反映されたかをポーリングで待つ。
// getBlocks() で最新の会話ブロックを取り、編集可能なユーザーターン数が targetTurnIndex 以下になれば
// （＝編集対象ターン以降が削除されたら）true で解決する。REWIND_APPLIED_TIMEOUT_MS を過ぎたら false。
// 16ms 間隔は約 1 フレーム（60fps）。Promise の reject は使わず、成否を boolean で返す設計。
function waitForRewindApplied(
  getBlocks: () => readonly DaemonTranscriptBlock[],
  targetTurnIndex: number,
): Promise<boolean> {
  return new Promise((resolve) => {
    const deadline = Date.now() + REWIND_APPLIED_TIMEOUT_MS;
    const poll = () => {
      if (countEditableUserTurns(getBlocks()) <= targetTurnIndex) {
        resolve(true);
      } else if (Date.now() >= deadline) {
        resolve(false);
      } else {
        setTimeout(poll, 16);
      }
    };
    poll();
  });
}

// 【補足】入力欄（composer）のツールバーに表示するボタンの一覧。
// `as const` で要素を文字列リテラル型に固定し、`satisfies` で「ComposerToolbarAction の配列として正しいか」を
// 型チェックする（型を広げずに検査だけする TypeScript 4.9+ の構文。Java には直接の対応物はない）。
const COMPOSER_TOOLBAR_ACTIONS = [
  'addMenu',
  'approvalMode',
  'workflowMode',
  'contextUsage',
  'model',
] as const satisfies readonly ComposerToolbarAction[];

// 【補足】モデル選択に表示するかの判定。提供終了（discontinued）したモデルは隠す。
const isVsCodeModelVisible = (model: { id: string }) =>
  !isDiscontinuedModel(model.id);

/** Host-only slash entries. Built per language so the menu is not half-English. （VS Code ホスト独自のスラッシュコマンド。メニューが英語と混在しないよう、言語ごとに組み立てる） */
// 【補足】/model, /auth, /account, /export（サブスクリプション有効時は /logout, /upgrade も）を返す。
// completionPriority が小さいほど補完候補の上位に出る【推測】。autoSubmit は選んだ時点で即送信する設定。
// これらのコマンドは web shell 側からホスト（下の onSlashCommand 等）に通知され、VS Code 側で処理される。
/** Host-only slash entries. Built per language so the menu is not half-English. */
function buildVsCodeSlashCommands(
  t: ChromeStrings,
  subscriptionEnabled: boolean,
) {
  return [
    {
      name: 'model',
      description: t('cmd.model.description'),
      completionLabel: t('cmd.model.label'),
      completionSection: t('cmd.section.model'),
      completionPriority: -110,
      autoSubmit: true,
    },
    {
      name: 'auth',
      description: t('cmd.auth.description'),
      completionSection: t('cmd.section.account'),
      completionPriority: -100,
      autoSubmit: true,
    },
    ...(subscriptionEnabled ? (['logout', 'upgrade'] as const) : []).map(
      (name) => ({
        name,
        description: t(`cmd.${name}.description`),
        completionSection: t('cmd.section.account'),
        completionPriority: -100,
        autoSubmit: true,
      }),
    ),
    {
      name: 'account',
      description: t('cmd.account.description'),
      completionLabel: t('cmd.account.label'),
      completionSection: t('cmd.section.account'),
      completionPriority: -100,
      autoSubmit: true,
    },
    {
      name: 'export',
      description: t('cmd.export.description'),
      completionSection: t('cmd.section.session'),
      completionPriority: -90,
      subcommands: ['html', 'md', 'json', 'jsonl'],
    },
  ];
}

// 【補足】VS Code 版では隠す（使えない/ヘッダーなど別 UI で代替している）CLI のスラッシュコマンド一覧。
// 例: /new・/resume はヘッダーの新規作成・履歴ボタンで代替、/theme は VS Code のテーマに追従するため不要。
const VSCODE_HIDDEN_SLASH_COMMANDS = [
  'theme',
  'language',
  'settings',
  'release',
  'schedule',
  'extensions',
  'workspace',
  'fork',
  'branch',
  'diff',
  'log',
  'prs',
  'new',
  'clear',
  'reset',
  'rename',
  'resume',
  'agents',
  'tasks',
] as const;

const ROOT_STYLE: CSSProperties = {
  display: 'flex',
  flex: '1 1 auto',
  width: '100%',
  height: '100%',
  minWidth: 0,
  minHeight: 0,
  overflow: 'hidden',
};

// 【補足】web-shell が使う CSS 変数（--background など shadcn 系のトークン）を、VS Code のテーマ色
// （--vscode-*）に対応付ける。これにより web-shell の UI が VS Code の配色に溶け込む。
// CSSProperties には `--xxx` のカスタムプロパティが定義されていないため `as CSSProperties` で型を合わせている。
const VSCODE_THEME_STYLE = {
  '--font-sans':
    'var(--vscode-chat-font-family, var(--vscode-font-family, system-ui, sans-serif))',
  '--font-mono':
    'var(--vscode-editor-font-family, ui-monospace, SFMono-Regular, monospace)',
  '--background': 'var(--vscode-sideBar-background)',
  '--foreground': 'var(--vscode-foreground)',
  '--card': 'var(--vscode-editorWidget-background)',
  '--card-foreground': 'var(--vscode-editorWidget-foreground)',
  '--popover': 'var(--vscode-dropdown-background)',
  '--popover-foreground': 'var(--vscode-dropdown-foreground)',
  '--primary': 'var(--vscode-button-background)',
  '--primary-foreground': 'var(--vscode-button-foreground)',
  '--secondary': 'var(--vscode-input-background)',
  '--secondary-foreground': 'var(--vscode-descriptionForeground)',
  '--muted': 'var(--vscode-sideBarSectionHeader-background)',
  '--muted-foreground': 'var(--vscode-descriptionForeground)',
  '--accent': 'var(--vscode-list-hoverBackground)',
  '--accent-foreground': 'var(--vscode-list-hoverForeground)',
  '--border': 'var(--vscode-widget-border, var(--vscode-panel-border))',
  '--ring': 'var(--vscode-focusBorder)',
  '--destructive': 'var(--vscode-errorForeground)',
  '--error-border': 'var(--vscode-inputValidation-errorBorder)',
  '--chat-editor-bg-primary': 'var(--vscode-input-background)',
  '--chat-editor-bg-tertiary': 'var(--vscode-toolbar-hoverBackground)',
  '--chat-editor-border-color':
    'var(--vscode-input-border, var(--vscode-widget-border))',
  '--chat-editor-text-primary': 'var(--vscode-input-foreground)',
  '--chat-editor-text-secondary': 'var(--vscode-descriptionForeground)',
  '--chat-editor-text-dimmed': 'var(--vscode-input-placeholderForeground)',
  '--chat-editor-accent-color': 'var(--vscode-focusBorder)',
  '--agent-gray-200': 'var(--vscode-input-border, var(--vscode-widget-border))',
  '--agent-gray-500': 'var(--vscode-descriptionForeground)',
  '--success-color': 'var(--vscode-testing-iconPassed, #89d185)',
  '--warning-color': 'var(--vscode-editorWarning-foreground, #cca700)',
  '--error-color': 'var(--vscode-errorForeground, #f48771)',
  '--scrollbar-thumb': 'var(--vscode-scrollbarSlider-background)',
  '--scrollbar-thumb-hover': 'var(--vscode-scrollbarSlider-hoverBackground)',
  '--scrollbar-track': 'transparent',
} as CSSProperties;

const SHELL_STYLE: CSSProperties = {
  ...ROOT_STYLE,
  ...VSCODE_THEME_STYLE,
  height: '100%',
};

// 【補足】ヘッダー/ツールバー用のグローバル CSS。スピナー用の @keyframes qwen-vscode-spin もここで定義し、
// QwenOnboarding.tsx・SessionHistoryDropdown.tsx からも同名アニメーションとして参照される。
// 幅 380px 以下ではアクティブファイルのボタンをアイコンだけに縮める。
const VSCODE_EMBEDDED_CSS = `
  @keyframes qwen-vscode-spin { to { transform: rotate(360deg); } }
  .qwen-vscode-header-button:hover,
  .qwen-vscode-header-button:focus-visible,
  .qwen-vscode-toolbar-button:hover,
  .qwen-vscode-toolbar-button:focus-visible {
    background: var(--vscode-toolbar-hoverBackground);
    outline: none;
  }
  .qwen-vscode-toolbar-start {
    display: inline-flex;
    min-width: 0;
    align-items: center;
    gap: 2px;
  }
  .qwen-vscode-active-file-label {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  @media (max-width: 380px) {
    .qwen-vscode-active-file {
      width: 28px !important;
      max-width: 28px !important;
      padding: 0 6px !important;
    }
    .qwen-vscode-active-file-label { display: none; }
  }
`;

// 【補足】VS Code が Webview の <body> に付ける data-vscode-theme-kind 属性（例: 'vscode-light'）から
// ライト/ダークを判定する。ハイコントラストなどは light を含まなければ dark 扱い。
function readTheme(): WebShellTheme {
  const kind = document.body.getAttribute('data-vscode-theme-kind') ?? '';
  return /light/i.test(kind) ? 'light' : 'dark';
}

// 【補足】デーモン接続に必要な実行時設定。拡張ホストから 'webShellBootstrap' メッセージで届く
// （下の receiveBootstrap 参照）。baseUrl はデーモンの URL、token は認証トークン、
// workspaceCwd はワークスペースの正規パス、sessionId は開くセッション（無ければ新規）、
// hostKind はサイドバーのビュー（view）かエディタ領域のパネル（panel）か。
interface RuntimeConfig {
  baseUrl: string;
  token?: string;
  clientId?: string;
  workspaceCwd?: string;
  subscriptionEnabled?: boolean;
  /**
   * The workspace path as VS Code spells it, sent only when it differs from
   * the canonical `workspaceCwd` (a symlinked folder). Every
   * `activeEditorChanged` payload carries a raw `uri.fsPath`, so relativizing
   * the active file has to accept either spelling.
   *
   * 日本語
   * VS Code 上での表記のワークスペースパス。正規化された `workspaceCwd` と異なる場合
   * （シンボリックリンクされたフォルダ）にだけ送られる。`activeEditorChanged` のペイロードは
   * 常に生の `uri.fsPath` を持つので、アクティブファイルを相対パス化する処理は両方の表記を受け入れる必要がある。
   */
  editorWorkspaceCwd?: string;
  sessionId?: string;
  hostKind?: 'view' | 'panel';
}

// 【補足】<body> の data-qwen-* 属性から初期の RuntimeConfig を読む。baseUrl が無ければ null。
// 【推測】現行の WebViewContent.ts はこれらの属性を出力しておらず、通常は null になって
// 'webShellBootstrap' メッセージ待ちになる（テストや旧来の HTML 埋め込みとの互換用）。
function readRuntimeConfig(): RuntimeConfig | null {
  const baseUrl = document.body.dataset.qwenDaemonBaseUrl;
  if (!baseUrl) return null;
  return {
    baseUrl,
    token: document.body.dataset.qwenDaemonToken || undefined,
    clientId: document.body.dataset.qwenDaemonClientId || undefined,
    subscriptionEnabled:
      document.body.dataset.qwenSubscriptionEnabled === 'true',
    workspaceCwd: document.body.dataset.qwenWorkspaceCwd || undefined,
    sessionId: document.body.dataset.qwenSessionId || undefined,
    hostKind:
      document.body.dataset.qwenHostKind === 'panel'
        ? 'panel'
        : document.body.dataset.qwenHostKind === 'view'
          ? 'view'
          : undefined,
  };
}

// 【補足】VS Code で現在アクティブなエディタのファイル情報。選択範囲があれば行番号も持つ。
// プロンプト送信時にコンテキストとして添付するのに使う（includeActiveFile で ON/OFF）。
interface ActiveFileContext {
  fileName: string;
  filePath: string;
  selection?: { startLine: number; endLine: number };
}

// 【補足】会話ログの上に出す通知バナー（情報/エラー）。action があれば「開く」ボタンでファイルを開ける。
interface HostNotice {
  tone: 'info' | 'error';
  text: string;
  action?: { label: string; path: string };
}

// 【補足】/account コマンドで表示するアカウント情報（認証方式・API の baseUrl・環境変数名・モデル ID）。
interface AccountInfo {
  authType?: string | null;
  baseUrl?: string | null;
  envKey?: string | null;
  modelId?: string | null;
  error?: string;
}

// 【補足】/insight（会話分析レポート生成）の進捗表示用データ。
interface InsightProgress {
  stage: string;
  progress: number;
  detail?: string;
}

// 【補足】過去のユーザーメッセージを編集中であることを示す状態。blockId は編集対象の会話ブロック ID。
interface EditingMessage {
  blockId?: string;
}

// 【補足】承認モードが自動（auto-edit: 編集を自動承認、yolo: すべて自動承認）かどうか。
// 自動承認なら権限確認の diff を VS Code で開く必要がないので、開いている diff を閉じる判断に使う。
function isAutomaticApprovalMode(modeId: unknown): boolean {
  return modeId === 'auto-edit' || modeId === 'yolo';
}

interface PermissionDiffPreview {
  path: string;
  oldText: string;
  newText: string;
}

// 【補足】権限確認ブロック（ツール実行の許可待ち）から、ファイル編集の差分情報を取り出す。
// toolCall.content 配列の中から type === 'diff' の要素を探し、path / oldText / newText を返す。
// toolCall はサーバーから来る unknown 寄りのデータなので、typeof による実行時チェックで安全に絞り込んでいる。
// `Extract<Union, {kind:'permission'}>` はユニオン型から kind が 'permission' のメンバーだけを取り出す型演算。
function permissionDiffPreview(
  block: Extract<DaemonTranscriptBlock, { kind: 'permission' }>,
): PermissionDiffPreview | undefined {
  const toolCall = block.toolCall;
  if (!toolCall || typeof toolCall !== 'object') return undefined;
  const content = (toolCall as { content?: unknown }).content;
  if (!Array.isArray(content)) return undefined;
  for (const item of content) {
    if (!item || typeof item !== 'object') continue;
    const diff = item as Record<string, unknown>;
    if (
      diff.type === 'diff' &&
      typeof diff.path === 'string' &&
      (typeof diff.oldText === 'string' || typeof diff.newText === 'string')
    ) {
      return {
        path: diff.path,
        oldText: typeof diff.oldText === 'string' ? diff.oldText : '',
        newText: typeof diff.newText === 'string' ? diff.newText : '',
      };
    }
  }
  return undefined;
}

// 【補足】Webview のルートコンポーネント。大量の状態を持つので主なものを整理する:
// - runtime: デーモン接続設定（'webShellBootstrap' で設定）。null の間は起動中表示。
// - authenticated / signedOut / authConnecting / authError: 認証状態。false ならオンボーディング画面。
// - subscriptionFlowId / subscriptionActivation: Qwen サブスクリプションのログインフロー状態。
// - sessions / sessionCursor / sessionHistoryOpen: セッション履歴ドロップダウン用。
// - switchingSessionId / creatingSession: セッション切り替え・新規作成中（オーバーレイ表示）。
// - editingMessage: 過去メッセージの編集（rewind して再送信）中かどうか。
// - 各種 useRef: 再描画を起こさずにイベントハンドラ間で最新値を共有するための箱。
//   `xxxRef.current = xxx;` を毎回の描画で代入するのは、古いクロージャ（stale closure）問題を避ける定番パターン。
export function EmbeddedApp() {
  const vscode = useVSCode();
  const language = useMemo(readLanguage, []);
  const t = useMemo(() => createChromeStrings(language), [language]);
  const [theme, setTheme] = useState<WebShellTheme>(readTheme);
  const initialRuntime = useMemo(readRuntimeConfig, []);
  const [runtime, setRuntime] = useState(initialRuntime);
  const slashCommands = useMemo(
    () => buildVsCodeSlashCommands(t, runtime?.subscriptionEnabled === true),
    [t, runtime?.subscriptionEnabled],
  );

  const runtimeRef = useRef(runtime);
  runtimeRef.current = runtime;
  const [runtimeError, setRuntimeError] = useState<string>();
  const [authenticated, setAuthenticated] = useState<boolean | null>(null);
  const [signedOut, setSignedOut] = useState(false);
  const authStateRef = useRef({ authenticated, signedOut });
  authStateRef.current = { authenticated, signedOut };
  const [authConnecting, setAuthConnecting] = useState(false);
  const [authError, setAuthError] = useState<string>();
  const [subscriptionFlowId, setSubscriptionFlowId] = useState<string>();
  const subscriptionFlowRef = useRef<string | undefined>(undefined);
  subscriptionFlowRef.current = subscriptionFlowId;
  const subscriptionActivation = useRef<
    | {
        requestId: string;
        resolve: (modelId: string) => void;
        reject: (error: unknown) => void;
      }
    | undefined
  >(undefined);
  const [hostNotice, setHostNotice] = useState<HostNotice>();
  const [accountInfo, setAccountInfo] = useState<AccountInfo>();
  const [insightProgress, setInsightProgress] = useState<InsightProgress>();
  const [insightReportPath, setInsightReportPath] = useState<string>();
  const [activeFile, setActiveFile] = useState<ActiveFileContext>();
  const [includeActiveFile, setIncludeActiveFile] = useState(true);
  const [sessionTitle, setSessionTitle] = useState(() => t('session.new'));
  const [sessionHistoryOpen, setSessionHistoryOpen] = useState(false);
  const [sessionSearchQuery, setSessionSearchQuery] = useState('');
  const [sessions, setSessions] = useState<DaemonSessionSummary[]>([]);
  const [sessionCursor, setSessionCursor] = useState<string>();
  const [sessionListLoading, setSessionListLoading] = useState(false);
  const [sessionListError, setSessionListError] = useState<string>();
  const [switchingSessionId, setSwitchingSessionId] = useState<string>();
  const [creatingSession, setCreatingSession] = useState(false);
  const [editingMessage, setEditingMessage] = useState<EditingMessage>();
  const latestSubmittedPromptRef = useRef<
    | {
        sessionId: string;
        prompt: string;
      }
    | undefined
  >(undefined);
  const sessionSwitchStartedAtRef = useRef(0);
  const sessionHistoryRequestRef = useRef(0);
  const sessionSwitchTimerRef = useRef<
    ReturnType<typeof setTimeout> | undefined
  >(undefined);
  const historyButtonRef = useRef<HTMLButtonElement>(null);
  const appRootRef = useRef<HTMLDivElement>(null);
  const shellRef = useRef<WebShellApi | null>(null);
  const [subscriptionDraft, setSubscriptionDraft] = useState<
    { modelId: string } | undefined
  >(undefined);
  const composerRef = useRef<WebShellComposerApi | null>(null);
  const currentModelIdRef = useRef<string | undefined>(undefined);
  const transcriptBlocksRef = useRef<readonly DaemonTranscriptBlock[]>([]);
  const openPermissionDiffsRef = useRef(new Map<string, string>());
  // The request whose host-owned diff the user closed without voting. While it
  // is set, the host does not reopen that diff and hands the edit preview back
  // to the web shell, which renders it inline (#10557).
  // 日本語
  // ユーザーが投票（許可/拒否）せずに閉じた、ホスト側 diff の権限確認リクエスト ID。これが設定されている間、
  // ホストはその diff を開き直さず、編集プレビューを web shell に返して会話ログ内にインライン表示させる（#10557）。
  // 【補足】hostOwnsEditDiffPreview: true なら編集プレビューは VS Code の diff エディタ側が持ち、web shell は表示しない。
  // webShellPermissionRequestIdRef: ホストに伝えた「保留中の権限確認 ID」。
  // focusedPermissionRequestIdRef: 既にフォーカスを移した権限確認 ID（同じものに何度もフォーカスしないため）。
  // contextMenuRowKeyRef: 右クリックされたメッセージ行のキー（コピー機能用）。
  const dismissedPermissionDiffIdRef = useRef<string | undefined>(undefined);
  const [hostOwnsEditDiffPreview, setHostOwnsEditDiffPreview] = useState(true);
  const webShellPermissionRequestIdRef = useRef<string | undefined>(undefined);
  const focusedPermissionRequestIdRef = useRef<string | undefined>(undefined);
  const contextMenuRowKeyRef = useRef<string | null>(null);
  const daemonBaseUrl = runtime?.baseUrl;
  const daemonToken = runtime?.token;
  // 【補足】デーモン用 HTTP クライアント。baseUrl / token が変わったときだけ作り直す（useMemo）。
  // subscriptionPaywallScene: 'plugin' はサブスクリプションの課金画面の表示場面を示す識別子【推測】。
  const daemonClient = useMemo(
    () =>
      daemonBaseUrl
        ? new DaemonClient({
            baseUrl: daemonBaseUrl,
            token: daemonToken,
            subscriptionPaywallScene: 'plugin',
          })
        : null,
    [daemonBaseUrl, daemonToken],
  );

  // 【補足】authRequest: 進行中の認証開始リクエストを中断するための AbortController。
  // subscriptionTransport: QwenSubscriptionPanel に渡す、デーモンのサブスクリプション API 群。
  // `.bind(daemonClient)` は this を固定するため（メソッドを単独の関数として渡すと this が失われる。Java との違い）。
  const authRequest = useRef<AbortController | null>(null);
  const subscriptionTransport = useMemo(
    () =>
      daemonClient && {
        getSubscriptionConfig:
          daemonClient.getSubscriptionConfig.bind(daemonClient),
        startSubscriptionLogin:
          daemonClient.startSubscriptionLogin.bind(daemonClient),
        getSubscriptionLogin:
          daemonClient.getSubscriptionLogin.bind(daemonClient),
        cancelSubscriptionLogin:
          daemonClient.cancelSubscriptionLogin.bind(daemonClient),
        getSubscriptionUserInfo:
          daemonClient.getSubscriptionUserInfo.bind(daemonClient),
        signOutSubscription:
          daemonClient.signOutSubscription.bind(daemonClient),
      },
    [daemonClient],
  );
  // 【補足】接続先（daemonClient やワークスペース）が変わったら認証関連の UI 状態をリセットする。
  // クリーンアップ（return の関数）では、古い接続向けの進行中の認証・サブスクリプション有効化を中断し、
  // ログインフロー中ならホストにキャンセルを通知する。
  useEffect(() => {
    setAuthConnecting(false);
    setSignedOut(false);
    setSubscriptionFlowId(undefined);
    setSubscriptionDraft(undefined);
    return () => {
      authRequest.current?.abort();
      subscriptionActivation.current?.reject(
        new DOMException('Cancelled', 'AbortError'),
      );
      subscriptionActivation.current = undefined;
      const flowId = subscriptionFlowRef.current;
      if (flowId)
        vscode.postMessage({
          type: 'qwenSubscriptionCancel',
          data: { flowId },
        });
    };
  }, [daemonClient, runtime?.workspaceCwd, vscode]);

  // 【補足】オンボーディングの「開始」ボタンや /auth から呼ばれる認証開始処理。
  // 1. 既に実行中なら二重実行しない。
  // 2. デーモンからサブスクリプション設定を取得し、有効かどうかを添えてホストに 'auth' を送る
  //    （ホスト側 WebViewProvider.ts が認証方法の選択 UI を出す）。
  // 3. 失敗時はエラー表示。中断（abort）された場合は何もしない。
  const openAuthentication = async () => {
    if (authRequest.current && !authRequest.current.signal.aborted) return;
    const request = new AbortController();
    authRequest.current = request;
    setAuthConnecting(true);
    setAuthError(undefined);
    setHostNotice((notice) =>
      notice?.text === t('auth.failed') ? undefined : notice,
    );
    try {
      const config = await daemonClient?.getSubscriptionConfig({
        signal: request.signal,
      });
      if (request.signal.aborted) return;
      vscode.postMessage({
        type: 'auth',
        data: { subscriptionEnabled: config?.enabled === true },
      });
    } catch {
      if (!request.signal.aborted) {
        setAuthConnecting(false);
        setAuthError(t('auth.failed'));
        setHostNotice({ tone: 'error', text: t('auth.failed') });
      }
    } finally {
      if (authRequest.current === request) authRequest.current = null;
    }
  };

  // 【補足】QwenSubscriptionPanel から呼ばれる「サブスクリプションを有効化してモデル ID を得る」処理。
  // Webview からは直接設定を書き換えられないので、ホストに 'qwenSubscriptionActivate' を送り、
  // 結果は後で 'qwenSubscriptionActivationResult' メッセージとして届く（receiveBootstrap で処理）。
  // それまで resolve/reject を subscriptionActivation.current に保管しておき、結果到着時に呼ぶ。
  // requestId で応答の取り違えを防ぎ、AbortSignal で中断されたらホストにキャンセルを伝える。
  const activateSubscription = (signal: AbortSignal) =>
    new Promise<string>((resolve, reject) => {
      signal.throwIfAborted();
      if (subscriptionActivation.current)
        throw new Error('Subscription activation is already running.');
      const flowId = subscriptionFlowRef.current;
      if (!flowId) throw new DOMException('Cancelled', 'AbortError');
      const requestId = crypto.randomUUID();
      const cancel = () => {
        if (subscriptionActivation.current?.requestId === requestId) {
          subscriptionActivation.current = undefined;
          vscode.postMessage({
            type: 'qwenSubscriptionCancel',
            data: { flowId },
          });
        }
        reject(signal.reason);
      };
      subscriptionActivation.current = {
        requestId,
        resolve: (modelId) => {
          signal.removeEventListener('abort', cancel);
          resolve(modelId);
        },
        reject: (error) => {
          signal.removeEventListener('abort', cancel);
          reject(error);
        },
      };
      signal.addEventListener('abort', cancel, { once: true });
      vscode.postMessage({
        type: 'qwenSubscriptionActivate',
        data: { flowId, requestId },
      });
    });

  const clearInsight = useCallback(() => {
    setInsightProgress(undefined);
    setInsightReportPath(undefined);
  }, []);

  // 【補足】メッセージ編集モードを抜け、入力欄を空にしてフォーカスを戻す。
  const cancelMessageEditing = useCallback(() => {
    setEditingMessage(undefined);
    composerRef.current?.clear({ text: true, tags: true });
    composerRef.current?.focus?.();
  }, []);

  useEffect(
    () => () => {
      if (sessionSwitchTimerRef.current) {
        clearTimeout(sessionSwitchTimerRef.current);
      }
    },
    [],
  );

  // Web Shell reports each distinct connection error value only once, so a
  // new identity here (e.g. when `t` is rebuilt on a language switch) re-runs
  // its notification effect without re-delivering a persisted error.
  // 日本語
  // Web Shell は接続エラーを値ごとに 1 回だけ通知する。そのため、ここで関数の同一性が変わっても
  // （例: 言語切り替えで `t` が作り直されたとき）通知用 effect が再実行されるだけで、
  // 既に通知済みのエラーが再配信されることはない。
  // 【補足】エラー時は切り替え中などの状態を解除し、エラー通知バナーを出す。
  const handleShellError = useCallback(
    (error: Error) => {
      clearInsight();
      setEditingMessage(undefined);
      setSwitchingSessionId(undefined);
      setCreatingSession(false);
      setHostNotice({
        tone: 'error',
        text: error.message || t('session.loadError'),
      });
    },
    [clearInsight, t],
  );

  // A retriable connection failure can leave a session switch pending
  // forever — neither settling into the exact session id nor erroring — and
  // the blocking overlay would lock the panel until a reload. Bound it the
  // way the pre-cutover host did.
  // 日本語
  // 再試行可能な接続失敗が起きると、セッション切り替えが「目的のセッション ID に落ち着く」ことも
  // 「エラーになる」こともなく永遠に保留されうる。そうなると操作をブロックするオーバーレイが
  // リロードするまでパネルを塞いでしまう。移行前（pre-cutover）のホストと同様に時間で上限を設ける。
  useEffect(() => {
    if (!switchingSessionId && !creatingSession) return;
    const timer = setTimeout(() => {
      setSwitchingSessionId(undefined);
      setCreatingSession(false);
      setHostNotice({ tone: 'error', text: t('session.switchTimeout') });
    }, SESSION_SWITCH_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [switchingSessionId, creatingSession, t]);

  // 【補足】セッション履歴を 1 ページ（20 件）取得する。cursor 無しは先頭から、ありは続きの追加読み込み。
  // 1. デーモンの listWorkspaceSessionsPage でこのワークスペースのアクティブなセッションを取得。
  // 2. サブセッション（親あり）、音声ライブ、定期タスク・サイドタスク・チャネル等のセッションを除外する。
  // 3. requestId（連番）で、より新しいリクエストが出ていたら古い結果は捨てる（競合対策）。
  // 4. 既存一覧と sessionId で重複排除してマージ。現在のセッションが一覧に無ければ補って追加する。
  const loadSessionHistory = useCallback(
    async (cursor?: string) => {
      if (!daemonClient || !runtime?.workspaceCwd || sessionListLoading) {
        return;
      }
      const requestId = ++sessionHistoryRequestRef.current;
      setSessionListLoading(true);
      setSessionListError(undefined);
      try {
        const page = await daemonClient
          .workspaceByCwd(runtime.workspaceCwd)
          .listWorkspaceSessionsPage({
            pageSize: 20,
            cursor,
            archiveState: 'active',
            view: 'organized',
            group: 'all',
          });
        const pageSessions = (
          Array.isArray(page.sessions) ? page.sessions : []
        ).filter(
          (session) =>
            !session.parentSessionId &&
            // Live voice threads are ordinary 'default' sessions carrying a
            // sourceId built from LIVE_SESSION_SOURCE_PREFIX in packages/cli;
            // the literal is inlined since the CLI is not a bundle dependency.
            // ライブ音声スレッドは普通の 'default' セッションだが、packages/cli の
            // LIVE_SESSION_SOURCE_PREFIX から作られた sourceId を持つ。CLI はバンドルの
            // 依存先ではないので、その文字列リテラルをここに直接書いている。
            !(
              session.sourceType === 'default' &&
              session.sourceId?.startsWith('realtime_voice:')
            ) &&
            !['scheduled_task', 'side_task', 'channel', 'qwen-live'].includes(
              session.sourceType ?? '',
            ),
        );
        if (requestId !== sessionHistoryRequestRef.current) return;
        setSessions((current) => {
          const merged = new Map(
            (cursor ? current : []).map((session) => [
              session.sessionId,
              session,
            ]),
          );
          for (const session of pageSessions) {
            merged.set(session.sessionId, session);
          }
          if (
            runtime.sessionId &&
            !merged.has(runtime.sessionId) &&
            runtime.workspaceCwd
          ) {
            merged.set(runtime.sessionId, {
              sessionId: runtime.sessionId,
              workspaceCwd: runtime.workspaceCwd,
              displayName: sessionTitle || undefined,
            });
          }
          return Array.from(merged.values());
        });
        setSessionCursor(page.nextCursor);
        setSessionListError(
          page.truncated ? t('session.historyIncomplete') : undefined,
        );
      } catch (error) {
        if (requestId !== sessionHistoryRequestRef.current) return;
        setSessionListError(
          error instanceof Error ? error.message : t('session.loadFailed'),
        );
      } finally {
        if (requestId === sessionHistoryRequestRef.current) {
          setSessionListLoading(false);
        }
      }
    },
    [
      daemonClient,
      runtime?.sessionId,
      runtime?.workspaceCwd,
      sessionListLoading,
      sessionTitle,
      t,
    ],
  );

  const openSessionHistory = useCallback(() => {
    setSessionHistoryOpen(true);
    setSessionSearchQuery('');
    void loadSessionHistory();
  }, [loadSessionHistory]);

  const closeSessionHistory = useCallback(() => {
    setSessionHistoryOpen(false);
    historyButtonRef.current?.focus();
  }, []);

  // 【補足】ターン出力の「レビュー」（変更ファイル一覧）を開く要求を受けて、
  // ホストに 'openDiffList' を送り VS Code の差分ビューで表示させる。
  const openReviewDiff = useCallback(
    (request: TurnOutputOpenRequest) => {
      if (request.kind !== 'review' || request.changes.length === 0) return;
      vscode.postMessage({
        type: 'openDiffList',
        data: {
          selectedPath: request.selectedPath,
          changes: request.changes.map((change) => ({
            path: change.path,
            additions: change.additions,
            deletions: change.deletions,
            diffs: change.diffs,
          })),
        },
      });
    },
    [vscode],
  );

  // 【補足】権限確認のために VS Code で開いた diff をすべて閉じ、関連状態を初期化する。
  // セッション切り替え時や自動承認モードへの切り替え時、アンマウント時に呼ばれる。
  // ホストには 'webShellPermissionState'（pending: false）で「保留中の権限確認なし」を伝える。
  const closeOpenPermissionDiffs = useCallback(() => {
    for (const [requestId, path] of openPermissionDiffsRef.current) {
      vscode.postMessage({ type: 'closeDiff', data: { path, requestId } });
    }
    openPermissionDiffsRef.current.clear();
    dismissedPermissionDiffIdRef.current = undefined;
    setHostOwnsEditDiffPreview(true);
    if (webShellPermissionRequestIdRef.current) {
      webShellPermissionRequestIdRef.current = undefined;
      vscode.postMessage({
        type: 'webShellPermissionState',
        data: { pending: false },
      });
    }
  }, [vscode]);

  // 【補足】web shell から会話ログ（transcript）が更新されるたびに呼ばれる中心的な同期処理。
  // 1. 最新ブロックを transcriptBlocksRef に保存（コピー機能・rewind 判定で使う）。
  // 2. 未解決の権限確認があり、ファイル編集の diff を含むなら、ホストに 'openDiff' を送って
  //    VS Code のエディタで差分を開く（ユーザーが閉じたもの＝dismissed は開き直さない）。
  // 3. もう保留でなくなった権限確認の diff は 'closeDiff' で閉じる。
  // 4. ホストに保留中の権限確認 ID を 'webShellPermissionState' で知らせる（diff エディタ側の
  //    「許可/拒否」ボタンから投票できるようにするため）。
  // 5. 新しい権限確認が出たら、次のフレームで権限パネルの選択肢ボタンにフォーカスを移す。
  const updateTranscript = useCallback(
    (blocks: readonly DaemonTranscriptBlock[]) => {
      transcriptBlocksRef.current = blocks;
      const pendingIds = new Set<string>();
      const pendingPermission = blocks.find(
        (block) => block.kind === 'permission' && !block.resolved,
      );
      const permissionToFocus =
        pendingPermission?.kind === 'permission'
          ? pendingPermission.requestId
          : undefined;
      if (pendingPermission?.kind === 'permission') {
        const diff = permissionDiffPreview(pendingPermission);
        if (diff) {
          const { path, oldText, newText } = diff;
          pendingIds.add(pendingPermission.requestId);
          if (
            !openPermissionDiffsRef.current.has(pendingPermission.requestId) &&
            dismissedPermissionDiffIdRef.current !== pendingPermission.requestId
          ) {
            openPermissionDiffsRef.current.set(
              pendingPermission.requestId,
              path,
            );
            vscode.postMessage({
              type: 'openDiff',
              data: {
                path,
                oldText,
                newText,
                source: 'web-shell',
                requestId: pendingPermission.requestId,
              },
            });
          }
        }
      }
      for (const [requestId, path] of openPermissionDiffsRef.current) {
        if (pendingIds.has(requestId)) continue;
        openPermissionDiffsRef.current.delete(requestId);
        vscode.postMessage({
          type: 'closeDiff',
          data: { path, requestId },
        });
      }
      if (
        dismissedPermissionDiffIdRef.current !== undefined &&
        dismissedPermissionDiffIdRef.current !== permissionToFocus
      ) {
        dismissedPermissionDiffIdRef.current = undefined;
        setHostOwnsEditDiffPreview(true);
      }
      const pendingDiffRequestId = pendingIds.values().next().value as
        | string
        | undefined;
      if (webShellPermissionRequestIdRef.current !== pendingDiffRequestId) {
        webShellPermissionRequestIdRef.current = pendingDiffRequestId;
        vscode.postMessage({
          type: 'webShellPermissionState',
          data: pendingDiffRequestId
            ? { pending: true, requestId: pendingDiffRequestId }
            : { pending: false },
        });
      }
      if (
        permissionToFocus &&
        focusedPermissionRequestIdRef.current !== permissionToFocus
      ) {
        focusedPermissionRequestIdRef.current = permissionToFocus;
        window.requestAnimationFrame(() => {
          const option = document.querySelector<HTMLButtonElement>(
            '[data-web-shell-permission-panel] [data-web-shell-permission-option][tabindex="0"]',
          );
          option?.focus();
        });
      }
    },
    [vscode],
  );

  useEffect(
    () => () => {
      closeOpenPermissionDiffs();
    },
    [closeOpenPermissionDiffs],
  );

  // 【補足】会話ログ内のリンクのクリックを横取りし、ワークスペース内ファイルへのリンクなら
  // ホストに 'openFile' を送って VS Code のエディタで開く。第 3 引数 true はキャプチャフェーズで
  // 受け取る指定で、web shell 側のクリック処理より先に処理するため。
  useEffect(() => {
    const openWorkspaceFile = (event: MouseEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      const anchor = target?.closest('a');
      if (!(anchor instanceof HTMLAnchorElement)) return;
      const filePath = resolveFileLinkFromAnchor(anchor);
      if (!filePath) return;
      event.preventDefault();
      event.stopPropagation();
      vscode.postMessage({ type: 'openFile', data: { path: filePath } });
    };
    document.addEventListener('click', openWorkspaceFile, true);
    return () => document.removeEventListener('click', openWorkspaceFile, true);
  }, [vscode]);

  // 【補足】右クリック（コンテキストメニュー）された行の data-message-row-key を記録する。
  // VS Code のコンテキストメニュー（package.json の webview/context）から「メッセージをコピー」が
  // 選ばれると、ホストから 'copyCommand' が届き、ここで記録した行を対象にコピーする。
  useEffect(() => {
    const trackContextMenu = (event: MouseEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      contextMenuRowKeyRef.current =
        target
          ?.closest('[data-message-row-key]')
          ?.getAttribute('data-message-row-key') ?? null;
      vscode.postMessage({ type: 'contextMenuTriggered', data: {} });
    };
    document.addEventListener('contextmenu', trackContextMenu, true);
    return () =>
      document.removeEventListener('contextmenu', trackContextMenu, true);
  }, [vscode]);

  // VS Code 1.143's webview guest script refocuses the webview's last
  // focused element right before running a clipboard execCommand (Ctrl+C,
  // context-menu Copy). The last focused element here is the composer's
  // contenteditable, and focusing an editable collapses the document text
  // selection, so the copy runs on an empty selection and lands nothing in
  // the clipboard. Keep the app root (a non-editable element) focused while
  // the pointer presses into a non-interactive area: focusing a
  // non-editable div preserves the selection, and an activeElement that is
  // not <body> makes the guest script skip the refocus.
  // 日本語
  // VS Code 1.143 の Webview ゲストスクリプトは、クリップボードの execCommand（Ctrl+C や
  // コンテキストメニューのコピー）を実行する直前に、Webview 内で最後にフォーカスされていた要素へ
  // フォーカスを戻す。ここでの最後のフォーカス要素は入力欄（composer）の contenteditable であり、
  // 編集可能要素にフォーカスすると文書のテキスト選択が解除されるため、コピーは空の選択に対して
  // 実行され、クリップボードに何も入らない。そこで、ポインターが操作対象でない領域を押したときは
  // アプリのルート要素（編集不可）にフォーカスを保つ。編集不可の div へのフォーカスは選択を保持し、
  // activeElement が <body> でなければゲストスクリプトはフォーカスの戻しを行わない。
  useEffect(() => {
    const keepSelectionFocus = (event: PointerEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      if (!target) return;
      if (
        target.closest(
          'button, a, input, textarea, select, [contenteditable="true"], [role="button"]',
        )
      ) {
        return;
      }
      appRootRef.current?.focus({ preventScroll: true });
    };
    document.addEventListener('pointerdown', keepSelectionFocus, true);
    return () =>
      document.removeEventListener('pointerdown', keepSelectionFocus, true);
  }, []);

  // 【補足】ホストからの 'copyCommand'（コンテキストメニューのコピー操作）を処理する。
  // copyMessage: 右クリックした行のメッセージ / copyAllMessages: 全会話 / copyLastReply: 最後の AI 応答。
  // Webview からはクリップボードへ直接書けない場合があるため、テキストを 'copyToClipboard' でホストに渡す。
  useEffect(() => {
    const handleCopyCommand = (event: MessageEvent) => {
      const message = event.data as {
        type?: string;
        data?: { action?: string };
      };
      if (message.type !== 'copyCommand') return;

      const blocks = transcriptBlocksRef.current;
      let text: string | null = null;
      if (message.data?.action === 'copyMessage') {
        const block = findBlockByRowKey(blocks, contextMenuRowKeyRef.current);
        text = block ? getBlockCopyText(block) : null;
      } else if (message.data?.action === 'copyAllMessages') {
        text = formatBlocksForCopyAll(blocks);
      } else if (message.data?.action === 'copyLastReply') {
        text = findLastAssistantText(blocks);
      }
      if (text) {
        vscode.postMessage({ type: 'copyToClipboard', data: { text } });
      }
    };
    window.addEventListener('message', handleCopyCommand);
    return () => window.removeEventListener('message', handleCopyCommand);
  }, [vscode]);

  // 【補足】VS Code のテーマ変更を検知する。VS Code はテーマ切り替え時に <body> の属性/クラスを
  // 書き換えるので、MutationObserver（DOM 変更の監視 API）で監視して theme を更新する。
  useEffect(() => {
    const observer = new MutationObserver(() => setTheme(readTheme()));
    observer.observe(document.body, {
      attributes: true,
      attributeFilter: ['data-vscode-theme-kind', 'class'],
    });
    return () => observer.disconnect();
  }, []);

  // 【補足】アカウント情報ダイアログ表示中だけ Escape で閉じられるようにする。
  useEffect(() => {
    if (!accountInfo) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setAccountInfo(undefined);
    };
    window.addEventListener('keydown', closeOnEscape);
    return () => window.removeEventListener('keydown', closeOnEscape);
  }, [accountInfo]);

  // 【補足】拡張ホスト → Webview のメッセージを一手に受け取るハンドラ（名前は bootstrap だが全種類を扱う）。
  // 主なメッセージ:
  // - webShellBootstrap / webShellBootstrapError: デーモン接続設定の受信 / 起動失敗。
  // - permissionDiffClosed / webShellPermissionDecision: VS Code 側の diff エディタが閉じられた / 許可・拒否が押された。
  // - qwenSubscription*: サブスクリプションログインの開始・終了・有効化結果。
  // - authState / authSuccess / authSignedOut / authCancelled / authError: 認証状態の変化。
  // - insight*: /insight の進捗・完了。exportCompleted: エクスポート完了。
  // - activeEditorChanged: アクティブなエディタの変更。modeChanged: 承認モードの変更。fileAttached: ファイル添付。
  // 登録直後に 'webShellReady' を送り、ホストに「受信準備ができた」ことを伝える（ここから bootstrap が始まる）。
  useEffect(() => {
    const receiveBootstrap = (event: MessageEvent) => {
      const message = event.data as {
        type?: string;
        data?: Record<string, unknown> | ReturnType<typeof readRuntimeConfig>;
      };
      const subscriptionData = message.data as
        | Record<string, unknown>
        | undefined;
      if (
        message.type === 'webShellBootstrap' &&
        typeof message.data?.baseUrl === 'string'
      ) {
        // 【補足】接続先が変わるので、前の接続で取得したセッション履歴を破棄する。
        // sessionHistoryRequestRef を進めて、進行中の履歴取得結果も無視させる。
        const nextRuntime = message.data as NonNullable<
          ReturnType<typeof readRuntimeConfig>
        >;
        sessionHistoryRequestRef.current++;
        setSessionHistoryOpen(false);
        setSessions([]);
        setSessionCursor(undefined);
        setSessionListLoading(false);
        setSessionListError(undefined);
        setRuntime(nextRuntime);
      } else if (message.type === 'webShellBootstrapError') {
        const errorData = message.data as {
          message?: unknown;
          reason?: unknown;
        } | null;
        const text =
          errorData?.reason === 'daemonPreAuthHostGate'
            ? t('boot.preAuthHostGate')
            : typeof errorData?.message === 'string'
              ? errorData.message
              : t('boot.failed');
        setRuntimeError(text);
        // Before bootstrap this renders as the full-panel startup state. After
        // it, `runtime` is set and that branch is gone, so the same failure
        // would be invisible — show it over the transcript instead.
        // 日本語
        // bootstrap 前なら、これはパネル全体の起動中表示として描画される。bootstrap 後は
        // `runtime` が設定済みでその分岐は無いため、同じ失敗が見えなくなってしまう。
        // そこで代わりに会話ログの上に通知として表示する。
        if (runtimeRef.current) setHostNotice({ tone: 'error', text });
      } else if (message.type === 'permissionDiffClosed') {
        const requestId = (message.data as { requestId?: unknown } | null)
          ?.requestId;
        // Same source gate as the decision handler below: MCP apps and artifact
        // previews run in scriptable sandboxed iframes inside this webview and
        // can postMessage here. This is not a vote, but it does flip who owns
        // the edit preview, so only the preload parent frame may send it.
        // 日本語
        // 下の投票（decision）ハンドラと同じ送信元チェック。MCP アプリやアーティファクトのプレビューは
        // この Webview 内のスクリプト実行可能なサンドボックス iframe で動いており、ここへ postMessage できる。
        // これは投票ではないが、編集プレビューの所有者（ホスト側 diff か web shell 内表示か）を切り替えるので、
        // preload の親フレーム（window.parent ＝ VS Code の Webview ホスト）からのものだけを受け付ける。
        if (typeof requestId === 'string' && event.source === window.parent) {
          openPermissionDiffsRef.current.delete(requestId);
          if (webShellPermissionRequestIdRef.current === requestId) {
            dismissedPermissionDiffIdRef.current = requestId;
            setHostOwnsEditDiffPreview(false);
          }
        }
      } else if (message.type === 'webShellPermissionDecision') {
        const decisionData = message.data as {
          decision?: unknown;
          requestId?: unknown;
        } | null;
        const decision = decisionData?.decision;
        const requestId = decisionData?.requestId;
        // 【補足】VS Code の diff エディタ上の「許可/拒否」ボタンからの投票。送信元が親フレームで、
        // かつ現在保留中の権限確認 ID と一致する場合だけ受け付ける（偽装・古い投票の防止）。
        // 実際の応答は web shell の respondToPendingPermission に委譲し、デーモンへ送られる。
        const isHostDecision =
          event.source === window.parent &&
          requestId === webShellPermissionRequestIdRef.current;
        if (
          (decision === 'allow' || decision === 'reject') &&
          typeof requestId === 'string' &&
          isHostDecision
        ) {
          const response = shellRef.current?.respondToPendingPermission?.(
            requestId,
            decision,
          );
          if (!response) {
            // The shell is not mounted yet, so the vote would die without a
            // rejection for `.catch` to see.
            // shell がまだマウントされていないので、投票は `.catch` が受け取れる
            // reject も無いまま消えてしまう。そこで通知を出す。
            if (runtimeRef.current) {
              setHostNotice({
                tone: 'info',
                text: t('permission.voteNotApplied'),
              });
            }
          } else {
            void response
              .then((handled) => {
                // A resolved `false` drops the vote as silently as a
                // rejection would — e.g. while catching up after a session
                // switch — but it is also the normal result when the
                // approval was resolved elsewhere one tick earlier. Notify
                // without the hard-error state reset of `handleShellError`.
                // 日本語
                // `false` で解決されると、reject と同じく投票は黙って捨てられる
                // （例: セッション切り替え後の追いつき中）。ただし、1 tick 前に別の場所で承認が
                // 解決済みだった場合の通常の結果でもある。`handleShellError` のような
                // 致命的エラー扱いの状態リセットはせず、通知だけ出す。
                if (!handled) {
                  setHostNotice({
                    tone: 'info',
                    text: t('permission.voteNotApplied'),
                  });
                }
              })
              .catch(handleShellError);
          }
        }
      } else if (message.type === 'error') {
        const text = (message.data as { message?: unknown } | null)?.message;
        if (typeof text === 'string') setHostNotice({ tone: 'error', text });
      } else if (
        // 【補足】ホストがサブスクリプションのログインフローを開始した。flowId を保存すると
        // 画面が QwenSubscriptionPanel に切り替わる（描画部分参照）。
        message.type === 'qwenSubscriptionAuth' &&
        typeof subscriptionData?.flowId === 'string'
      ) {
        setAuthError(undefined);
        setAuthConnecting(false);
        setSubscriptionFlowId(subscriptionData.flowId);
      } else if (
        message.type === 'qwenSubscriptionClosed' &&
        subscriptionData?.flowId === subscriptionFlowRef.current
      ) {
        setSubscriptionFlowId(undefined);
        subscriptionActivation.current?.reject(
          new DOMException('Cancelled', 'AbortError'),
        );
        subscriptionActivation.current = undefined;
      } else if (
        message.type === 'qwenSubscriptionActivationResult' &&
        subscriptionData?.flowId === subscriptionFlowRef.current
      ) {
        const pending = subscriptionActivation.current;
        if (pending && pending.requestId === subscriptionData?.requestId) {
          subscriptionActivation.current = undefined;
          if (subscriptionData?.error) {
            pending.reject(
              Object.assign(new Error('Subscription activation failed.'), {
                body: subscriptionData.body,
              }),
            );
          } else if (typeof subscriptionData.modelId === 'string') {
            if (subscriptionData.draft === true) {
              setSubscriptionDraft({ modelId: subscriptionData.modelId });
            }
            pending.resolve(subscriptionData.modelId);
          } else {
            pending.reject(
              new Error('Subscription activation did not return a model.'),
            );
          }
        }
      } else if (message.type === 'accountInfo' && message.data) {
        setAccountInfo(message.data as AccountInfo);
      } else if (message.type === 'authState') {
        const state = (message.data as { authenticated?: unknown } | null)
          ?.authenticated;
        setAuthenticated(typeof state === 'boolean' ? state : null);
        if (state === false) {
          setAuthConnecting(false);
          clearInsight();
        } else if (state === true) {
          setSignedOut(false);
          setAuthConnecting(false);
          setAuthError(undefined);
        }
      } else if (message.type === 'authSignedOut') {
        // 【補足】サインアウト完了。オンボーディングを出さず「サインアウト済み」状態にし、
        // 利用可能なモデル一覧を web shell に再取得させる。
        setAuthenticated(false);
        setSignedOut(true);
        setAuthConnecting(false);
        setAuthError(undefined);
        setSubscriptionFlowId(undefined);
        setHostNotice(undefined);
        setSubscriptionDraft(undefined);
        void shellRef.current?.refreshModels().catch((error: unknown) => {
          console.error('Unable to refresh models after sign-out', error);
        });
        clearInsight();
      } else if (
        message.type === 'authSuccess' ||
        message.type === 'agentConnected'
      ) {
        setAuthenticated(true);
        setSignedOut(false);
        setAuthConnecting(false);
        setAuthError(undefined);
        if (message.type === 'authSuccess') {
          if (subscriptionData?.chatProviderConfigured === true) {
            setSubscriptionDraft(undefined);
          }
          void shellRef.current?.refreshModels().catch((error: unknown) => {
            console.error('Unable to refresh models after sign-in', error);
          });
          setHostNotice({
            tone: 'info',
            text:
              typeof subscriptionData?.['message'] === 'string'
                ? subscriptionData['message']
                : t('auth.signedIn'),
          });
        }
      } else if (message.type === 'authCancelled') {
        // 【補足】認証フローがキャンセルされた。
        // A cancelled auth flow must not hide an already-authenticated
        // session behind the onboarding screen; only an unknown auth state
        // settles to unauthenticated here.
        // 日本語
        // 認証フローのキャンセルによって、既に認証済みのセッションをオンボーディング画面の裏に
        // 隠してはならない。ここで未認証に確定させるのは、認証状態が不明（null）の場合だけ。
        setAuthenticated((current) => current ?? false);
        setAuthConnecting(false);
        setAuthError(undefined);
        clearInsight();
      } else if (
        message.type === 'authError' ||
        message.type === 'agentConnectionError'
      ) {
        const data = message.data as {
          message?: unknown;
          error?: unknown;
        } | null;
        const text =
          typeof data?.message === 'string'
            ? data.message
            : typeof data?.error === 'string'
              ? data.error
              : t('auth.failed');
        // 【補足】既に認証済み（またはサインアウト済み）なら、再認証の失敗は通知バナーだけにし、
        // 会話画面はそのまま残す。それ以外は未認証扱いにしてオンボーディング画面にエラーを出す。
        if (
          message.type === 'authError' &&
          (authStateRef.current.authenticated === true ||
            authStateRef.current.signedOut)
        ) {
          setHostNotice({ tone: 'error', text });
        } else {
          setAuthenticated(false);
          setSignedOut(false);
        }
        setAuthConnecting(false);
        setAuthError(text);
        clearInsight();
      } else if (message.type === 'insightProgress' && message.data) {
        const data = message.data as {
          stage?: unknown;
          progress?: unknown;
          detail?: unknown;
        };
        if (
          typeof data.stage === 'string' &&
          typeof data.progress === 'number'
        ) {
          setInsightReportPath(undefined);
          setInsightProgress({
            stage: data.stage,
            progress: data.progress,
            detail: typeof data.detail === 'string' ? data.detail : undefined,
          });
        }
      } else if (message.type === 'insightProgressCleared') {
        clearInsight();
      } else if (message.type === 'insightReportReady') {
        const path = (message.data as { path?: unknown } | null)?.path;
        setInsightProgress(undefined);
        setInsightReportPath(typeof path === 'string' ? path : undefined);
      } else if (message.type === 'message' && message.data) {
        const data = message.data as {
          content?: unknown;
          localOnly?: unknown;
        };
        if (data.localOnly && typeof data.content === 'string') {
          setHostNotice({ tone: 'info', text: data.content });
        }
      } else if (message.type === 'exportCompleted' && message.data) {
        const data = message.data as {
          format?: unknown;
          filename?: unknown;
          filePath?: unknown;
        };
        if (
          typeof data.format === 'string' &&
          typeof data.filename === 'string' &&
          typeof data.filePath === 'string'
        ) {
          setHostNotice({
            tone: 'info',
            text: `Session exported to ${data.format}: ${data.filename}`,
            action: { label: 'Open', path: data.filePath },
          });
        }
      } else if (message.type === 'activeEditorChanged') {
        const data = message.data as {
          fileName?: unknown;
          filePath?: unknown;
          selection?: ActiveFileContext['selection'];
        };
        if (
          typeof data.fileName === 'string' &&
          typeof data.filePath === 'string'
        ) {
          setActiveFile({
            fileName: data.fileName,
            filePath: data.filePath,
            selection: data.selection,
          });
        } else {
          setActiveFile(undefined);
        }
      } else if (
        message.type === 'modeChanged' ||
        message.type === 'modeInfo'
      ) {
        const modeData = message.data as {
          modeId?: unknown;
          currentModeId?: unknown;
        } | null;
        const modeId = modeData?.modeId ?? modeData?.currentModeId;
        if (isAutomaticApprovalMode(modeId)) {
          closeOpenPermissionDiffs();
        } else {
          updateTranscript(transcriptBlocksRef.current);
        }
      } else if (message.type === 'fileAttached') {
        // 【補足】エクスプローラー等から「チャットに添付」されたファイルを、入力欄に @path のタグとして追加する。
        const data = message.data as {
          id?: unknown;
          name?: unknown;
          value?: unknown;
        };
        if (typeof data.name === 'string' && typeof data.value === 'string') {
          composerRef.current?.addTags([
            {
              id:
                typeof data.id === 'string'
                  ? data.id
                  : `vscode-file:${data.value}`,
              kind: 'file',
              label: data.name,
              value: data.value,
              metadata: { path: data.value },
              serialized: `@${data.value}`,
            },
          ]);
          composerRef.current?.focus?.();
        }
      }
    };
    window.addEventListener('message', receiveBootstrap);
    vscode.postMessage({ type: 'webShellReady', data: {} });
    return () => window.removeEventListener('message', receiveBootstrap);
  }, [
    clearInsight,
    closeOpenPermissionDiffs,
    handleShellError,
    t,
    updateTranscript,
    vscode,
  ]);

  // 【補足】ここから描画。runtime がまだ無い（bootstrap 待ち/失敗）間は、起動中表示かエラーだけを出す。
  const sessionTransitionLabel = creatingSession
    ? t('session.creating')
    : switchingSessionId
      ? t('session.switching')
      : undefined;

  if (!runtime) {
    return (
      <div
        role="status"
        style={{
          display: 'flex',
          flex: '1 1 auto',
          minWidth: 0,
          minHeight: 0,
          alignItems: 'center',
          justifyContent: 'center',
          gap: 8,
          color: 'var(--vscode-descriptionForeground)',
        }}
      >
        {!runtimeError && (
          <>
            <style>
              {'@keyframes qwen-vscode-spin{to{transform:rotate(360deg)}}'}
            </style>
            <LoaderCircle
              size={18}
              aria-hidden="true"
              style={{ animation: 'qwen-vscode-spin 0.8s linear infinite' }}
            />
          </>
        )}
        <span>{runtimeError ?? t('boot.starting')}</span>
      </div>
    );
  }

  // 【補足】メイン画面の描画構造（上から順に）:
  // 1. セッション履歴ドロップダウン（sessionHistoryOpen のとき。SessionHistoryDropdown.tsx）。
  // 2. ヘッダー: 現在のセッション名（クリックで履歴を開く）と「新規セッション」ボタン。
  // 3. 通知バナー（hostNotice）と /insight の進捗/完了バー。
  // 4. サブスクリプションログイン中なら QwenOnboarding の中に QwenSubscriptionPanel を表示。
  // 5. 未認証なら QwenOnboarding、それ以外は WebShellWithProviders（チャット本体）。
  //    下の JSX コメント「Keep the session providers mounted when subscription login replaces the view.」の訳:
  //    サブスクリプションログインが画面を置き換えている間も、セッションのプロバイダー（WebShellWithProviders）は
  //    マウントしたままにする（viewHidden で隠すだけにして、接続や会話状態を失わないため）。
  // 6. /account のアカウント情報ダイアログ。
  // data-vscode-context はコンテキストメニュー（右クリック）の表示条件に使う VS Code の仕組み。
  return (
    <div
      ref={appRootRef}
      tabIndex={-1}
      style={{
        ...ROOT_STYLE,
        position: 'relative',
        flexDirection: 'column',
        outline: 'none',
      }}
      data-vscode-context='{"webviewSection":"chat-messages"}'
    >
      <style>{VSCODE_EMBEDDED_CSS}</style>
      {sessionHistoryOpen && (
        <SessionHistoryDropdown
          t={t}
          sessions={sessions}
          currentSessionId={runtime.sessionId}
          searchQuery={sessionSearchQuery}
          loading={sessionListLoading}
          hasMore={Boolean(sessionCursor)}
          error={sessionListError}
          onSearchChange={setSessionSearchQuery}
          onClose={closeSessionHistory}
          onLoadMore={() => void loadSessionHistory(sessionCursor)}
          onSelect={(session) => {
            // 【補足】履歴からセッションを選んだときの切り替え処理。
            // 開いている diff・編集状態・入力欄をクリアし、切り替え中表示にしてから、
            // 次の描画フレームで runtime.sessionId を差し替える。WebShellWithProviders は
            // sessionId prop の変化を受けてそのセッションを読み込み、完了すると onSessionIdChange が呼ばれる。
            if (session.sessionId === runtime.sessionId) return;
            closeOpenPermissionDiffs();
            clearInsight();
            closeSessionHistory();
            setEditingMessage(undefined);
            composerRef.current?.clear({ text: true, tags: true });
            setSwitchingSessionId(session.sessionId);
            sessionSwitchStartedAtRef.current = Date.now();
            setSessionTitle(session.displayName || t('session.past'));
            requestAnimationFrame(() => {
              setRuntime((current) =>
                current && current.sessionId !== session.sessionId
                  ? { ...current, sessionId: session.sessionId }
                  : current,
              );
            });
          }}
          onRename={async (session, title) => {
            // 【補足】デーモンの updateSessionMetadata でセッション名を変更し、一覧と（現在のセッションなら）
            // ヘッダー表示を更新する。エディタ領域のパネルならタブのタイトルもホストに更新させる。
            if (!daemonClient || !runtime.workspaceCwd) {
              return;
            }
            setSessionListError(undefined);
            try {
              const result = await daemonClient
                .workspaceByCwd(runtime.workspaceCwd)
                .updateSessionMetadata(session.sessionId, {
                  displayName: title,
                });
              const displayName = result.displayName || title;
              setSessions((current) =>
                current.map((entry) =>
                  entry.sessionId === session.sessionId
                    ? { ...entry, displayName }
                    : entry,
                ),
              );
              if (session.sessionId === runtime.sessionId) {
                setSessionTitle(displayName);
                if (runtime.hostKind === 'panel') {
                  vscode.postMessage({
                    type: 'updatePanelTitle',
                    data: { title: displayName },
                  });
                }
              }
            } catch (error) {
              setSessionListError(
                error instanceof Error
                  ? error.message
                  : t('session.renameFailed'),
              );
            }
          }}
          onDelete={async (session) => {
            // 【補足】デーモンの deleteSessionsData でセッションのデータを削除する。現在のセッションは削除しない。
            if (
              !daemonClient ||
              !runtime.workspaceCwd ||
              !session.sessionId ||
              session.sessionId === runtime.sessionId
            ) {
              return;
            }
            setSessionListError(undefined);
            try {
              await daemonClient
                .workspaceByCwd(runtime.workspaceCwd)
                .deleteSessionsData([session.sessionId]);
              setSessions((current) =>
                current.filter(
                  (entry) => entry.sessionId !== session.sessionId,
                ),
              );
            } catch (error) {
              setSessionListError(
                error instanceof Error
                  ? error.message
                  : t('session.deleteFailed'),
              );
            }
          }}
        />
      )}
      <div
        style={{
          display: 'flex',
          height: 30,
          flex: '0 0 30px',
          alignItems: 'center',
          gap: 8,
          padding: '0 10px',
          borderBottom: '1px solid var(--vscode-panel-border)',
          background: 'var(--vscode-sideBar-background)',
          color: 'var(--vscode-sideBar-foreground)',
        }}
      >
        <button
          ref={historyButtonRef}
          type="button"
          className="qwen-vscode-header-button"
          title={t('header.history')}
          aria-label={t('header.history')}
          aria-haspopup="dialog"
          aria-expanded={sessionHistoryOpen}
          aria-controls={
            sessionHistoryOpen ? 'qwen-session-history' : undefined
          }
          disabled={Boolean(switchingSessionId || creatingSession)}
          onClick={() => {
            if (sessionHistoryOpen) closeSessionHistory();
            else openSessionHistory();
          }}
          style={{
            display: 'inline-flex',
            minWidth: 0,
            maxWidth: 'calc(100% - 32px)',
            alignItems: 'center',
            gap: 5,
            overflow: 'hidden',
            padding: '2px 6px',
            border: 0,
            borderRadius: 4,
            background: 'transparent',
            color: 'inherit',
            font: 'inherit',
            fontWeight: 600,
            cursor: switchingSessionId || creatingSession ? 'wait' : 'pointer',
            opacity: switchingSessionId || creatingSession ? 0.55 : 1,
          }}
        >
          <span
            style={{
              minWidth: 0,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            {sessionTitle}
          </span>
          {sessionTransitionLabel ? (
            <span
              role="status"
              aria-label={sessionTransitionLabel}
              style={{ display: 'inline-flex' }}
            >
              <LoaderCircle
                size={15}
                aria-hidden="true"
                style={{ animation: 'qwen-vscode-spin 0.8s linear infinite' }}
              />
            </span>
          ) : (
            <ChevronDown size={15} strokeWidth={1.8} aria-hidden="true" />
          )}
        </button>
        <span style={{ flex: 1 }} />
        <button
          type="button"
          className="qwen-vscode-header-button"
          title={t('header.newSession')}
          aria-label={t('header.newSession')}
          disabled={Boolean(
            switchingSessionId || creatingSession || authenticated === false,
          )}
          onClick={() => {
            // 【補足】「新規セッション」ボタン。
            // - エディタ領域のパネル（hostKind === 'panel'）では、新しいチャットタブを開くようホストに依頼する
            //   （現在のモデル ID を引き継ぐ）。
            // - サイドバーでは web shell の createNewSession() でその場に新規セッションを作る。
            //   作成中は creatingSession でオーバーレイを出し、失敗したら通知する。
            setSessionHistoryOpen(false);
            if (runtime.hostKind === 'panel') {
              vscode.postMessage({
                type: 'openNewChatTab',
                data: currentModelIdRef.current
                  ? { modelId: currentModelIdRef.current }
                  : {},
              });
              return;
            }
            closeOpenPermissionDiffs();
            clearInsight();
            const createNewSession = shellRef.current?.createNewSession;
            if (!createNewSession) return;
            setEditingMessage(undefined);
            composerRef.current?.clear({ text: true, tags: true });
            setCreatingSession(true);
            void createNewSession()
              .then((created) => {
                if (created) {
                  setSessionTitle(t('session.new'));
                  return;
                }
                setHostNotice({
                  tone: 'error',
                  text: t('session.createFailed'),
                });
              })
              .catch((error) => {
                setHostNotice({
                  tone: 'error',
                  text:
                    error instanceof Error
                      ? error.message
                      : t('session.createFailed'),
                });
              })
              .finally(() => setCreatingSession(false));
          }}
          style={{
            display: 'inline-flex',
            width: 24,
            height: 24,
            flex: '0 0 auto',
            alignItems: 'center',
            justifyContent: 'center',
            padding: 0,
            border: 0,
            borderRadius: 4,
            background: 'transparent',
            color: 'inherit',
            cursor:
              switchingSessionId || creatingSession
                ? 'wait'
                : authenticated === false
                  ? 'not-allowed'
                  : 'pointer',
            opacity:
              switchingSessionId || creatingSession || authenticated === false
                ? 0.55
                : 1,
          }}
        >
          <Plus size={16} strokeWidth={1.8} aria-hidden="true" />
        </button>
      </div>
      {hostNotice && (
        <div
          role={hostNotice.tone === 'error' ? 'alert' : 'status'}
          style={{
            display: 'flex',
            minWidth: 0,
            alignItems: 'center',
            gap: 8,
            padding: '6px 10px',
            borderBottom: '1px solid var(--vscode-panel-border)',
            color:
              hostNotice.tone === 'error'
                ? 'var(--vscode-errorForeground)'
                : 'var(--vscode-foreground)',
            background: 'var(--vscode-sideBarSectionHeader-background)',
            fontSize: 12,
          }}
        >
          <span
            style={{
              minWidth: 0,
              flex: 1,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
            title={hostNotice.text}
          >
            {hostNotice.text}
          </span>
          {hostNotice.action && (
            <button
              type="button"
              onClick={() =>
                vscode.postMessage({
                  type: 'openFile',
                  data: { path: hostNotice.action?.path },
                })
              }
              style={{
                flex: '0 0 auto',
                padding: '2px 6px',
                border: 0,
                borderRadius: 3,
                background: 'var(--vscode-button-secondaryBackground)',
                color: 'var(--vscode-button-secondaryForeground)',
                font: 'inherit',
                cursor: 'pointer',
              }}
            >
              {hostNotice.action.label}
            </button>
          )}
          <button
            type="button"
            title={t('notice.dismiss')}
            aria-label={t('notice.dismiss')}
            onClick={() => setHostNotice(undefined)}
            style={{
              display: 'inline-flex',
              width: 20,
              height: 20,
              alignItems: 'center',
              justifyContent: 'center',
              padding: 0,
              border: 0,
              background: 'transparent',
              color: 'inherit',
              cursor: 'pointer',
            }}
          >
            <X size={13} aria-hidden="true" />
          </button>
        </div>
      )}
      {(insightProgress || insightReportPath) && (
        <div
          data-testid="insight-status"
          role="status"
          style={{
            display: 'flex',
            minWidth: 0,
            alignItems: 'center',
            gap: 10,
            padding: '6px 10px',
            borderBottom: '1px solid var(--vscode-panel-border)',
            background: 'var(--vscode-sideBarSectionHeader-background)',
            color: 'var(--vscode-foreground)',
            fontSize: 12,
          }}
        >
          {insightProgress ? (
            <>
              <div style={{ minWidth: 0, flex: 1 }}>
                <div
                  style={{
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {insightProgress.stage}
                </div>
                <div
                  title={insightProgress.detail ?? t('insight.progressDetail')}
                  style={{
                    overflow: 'hidden',
                    color: 'var(--vscode-descriptionForeground)',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {insightProgress.detail ?? t('insight.progressDetail')}
                </div>
              </div>
              <span
                style={{ flex: '0 0 auto', fontVariantNumeric: 'tabular-nums' }}
              >
                {Math.max(
                  0,
                  Math.min(100, Math.round(insightProgress.progress)),
                )}
                %
              </span>
            </>
          ) : (
            <>
              <span
                title={insightReportPath}
                style={{
                  minWidth: 0,
                  flex: 1,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
              >
                {t('insight.ready')} {insightReportPath}
              </span>
              <button
                type="button"
                onClick={() =>
                  vscode.postMessage({
                    type: 'openInsightReport',
                    data: { path: insightReportPath },
                  })
                }
                style={{
                  flex: '0 0 auto',
                  padding: '2px 8px',
                  border: 0,
                  borderRadius: 3,
                  background: 'var(--vscode-button-secondaryBackground)',
                  color: 'var(--vscode-button-secondaryForeground)',
                  font: 'inherit',
                  cursor: 'pointer',
                }}
              >
                Open
              </button>
            </>
          )}
        </div>
      )}
      {subscriptionFlowId && subscriptionTransport ? (
        <QwenOnboarding
          connecting={false}
          t={t}
          onGetStarted={() => {
            void openAuthentication();
          }}
        >
          <QwenSubscriptionPanel
            key={subscriptionFlowId}
            transport={subscriptionTransport}
            language={language}
            theme={theme}
            style={
              {
                ...SHELL_STYLE,
                '--font-mono': 'var(--vscode-font-family)',
                height: 'auto',
                padding: 0,
                overflow: 'visible',
                background: 'transparent',
              } as CSSProperties
            }
            onOpenExternal={(url) =>
              vscode.postMessage({ type: 'openExternalUrl', data: { url } })
            }
            onSignedOut={() =>
              vscode.postMessage({
                type: 'qwenSubscriptionSignedOut',
                data: { flowId: subscriptionFlowId },
              })
            }
            onClose={() =>
              vscode.postMessage({
                type: 'qwenSubscriptionCancel',
                data: { flowId: subscriptionFlowId },
              })
            }
            onOtherProviders={() =>
              vscode.postMessage({
                type: 'qwenSubscriptionOtherProviders',
                data: { flowId: subscriptionFlowId },
              })
            }
            onAuthError={(message) =>
              vscode.postMessage({
                type: 'qwenSubscriptionError',
                data: { flowId: subscriptionFlowId, message },
              })
            }
            onActivate={activateSubscription}
            onActivated={(message) =>
              vscode.postMessage({
                type: 'qwenSubscriptionComplete',
                data: { flowId: subscriptionFlowId, message },
              })
            }
          />
        </QwenOnboarding>
      ) : null}
      {/* Keep the session providers mounted when subscription login replaces the view. */}
      {authenticated === false && !signedOut ? (
        subscriptionFlowId ? null : (
          <QwenOnboarding
            connecting={authConnecting}
            error={authError}
            t={t}
            onGetStarted={() => {
              void openAuthentication();
            }}
          />
        )
      ) : (
        <WebShellWithProviders
          baseUrl={runtime.baseUrl}
          token={runtime.token}
          clientId={runtime.clientId}
          lockWorkspaceCwd={runtime.workspaceCwd}
          sessionId={runtime.sessionId}
          className="qwen-code-vscode-web-shell"
          style={SHELL_STYLE}
          viewHidden={Boolean(subscriptionFlowId)}
          theme={theme}
          // No `language` prop on purpose: the shell resolves its own UI
          // language (daemon setting, then browser locale), so a pick in its
          // settings dialog is not reset to the host chrome language.
          // `readLanguage` above feeds only the chrome's own copy table.
          // 日本語
          // 意図的に `language` prop を渡していない。shell は自分で UI 言語を決める（デーモンの設定、
          // 次にブラウザのロケール）ので、shell の設定ダイアログで選んだ言語がホストの外枠（chrome）の
          // 言語で上書きされることはない。上の `readLanguage` はこの外枠の文言テーブルにだけ使われる。
          sessionSourceType={
            runtime.sessionId ? undefined : VSCODE_SESSION_SOURCE_TYPE
          }
          shellRef={shellRef}
          subscriptionDraft={subscriptionDraft}
          header={{ items: [] }}
          onSessionIdChange={(sessionId) => {
            // 【補足】web shell が表示中のセッション ID が変わったときに呼ばれる。
            // 1. 切り替え中に別のセッション ID が来たら（古い通知）無視する。
            // 2. 権限確認・insight・編集状態をリセットし、ホストに 'webShellSessionChanged' を通知する
            //    （ホストはパネルの復元などのために現在のセッションを記録する【推測】）。
            // 3. runtime.sessionId を同期し、目的のセッションに着いたら最低表示時間を守ってから切り替え中表示を消す。
            if (switchingSessionId && sessionId !== switchingSessionId) return;
            if (sessionId) setSubscriptionDraft(undefined);
            webShellPermissionRequestIdRef.current = undefined;
            clearInsight();
            setEditingMessage(undefined);
            vscode.postMessage({
              type: 'webShellSessionChanged',
              data: {
                sessionId,
                workspaceCwd: runtime.workspaceCwd,
              },
            });
            setRuntime((current) =>
              current && current.sessionId !== sessionId
                ? { ...current, sessionId }
                : current,
            );
            if (sessionId === switchingSessionId) {
              const remaining = Math.max(
                0,
                SESSION_SWITCH_MIN_VISIBLE_MS -
                  (Date.now() - sessionSwitchStartedAtRef.current),
              );
              if (sessionSwitchTimerRef.current) {
                clearTimeout(sessionSwitchTimerRef.current);
              }
              sessionSwitchTimerRef.current = setTimeout(() => {
                setSwitchingSessionId(undefined);
                sessionSwitchTimerRef.current = undefined;
              }, remaining);
            }
          }}
          onSessionInfoChange={({ sessionId, sessionName }) => {
            // 【補足】セッション名が変わったら（AI による自動命名など）ヘッダーとパネルタイトルを更新する。
            if (!switchingSessionId || sessionId === switchingSessionId) {
              const title = sessionName || t('session.new');
              setSessionTitle(title);
              if (runtime.hostKind === 'panel') {
                vscode.postMessage({
                  type: 'updatePanelTitle',
                  data: { title },
                });
              }
            }
          }}
          onModelChange={(modelId, authType) => {
            // 【補足】モデル変更をホストに伝える（設定への保存などはホスト側 WebViewProvider.ts が行う）。
            vscode.postMessage({
              type: 'webShellModelChanged',
              data: { workspaceCwd: runtime.workspaceCwd, modelId, authType },
            });
          }}
          onError={handleShellError}
          sidebar={false}
          compactThinking
          collapseCompletedTurns
          hostOwnsEditDiffPreview={hostOwnsEditDiffPreview}
          composerToolbarActions={COMPOSER_TOOLBAR_ACTIONS}
          mainModelFilter={isVsCodeModelVisible}
          compactComposerOverlays
          autoSubmitSlashCommands
          askUserFreeTextLabel={t('askUser.other')}
          additionalSlashCommands={slashCommands}
          hiddenSlashCommands={[...VSCODE_HIDDEN_SLASH_COMMANDS]}
          onSlashCommand={({ command, input }) => {
            // 【補足】VS Code ホストが処理するスラッシュコマンド。true を返すと web shell 側の処理は行われず、
            // false なら web shell（＝デーモン）側に処理を任せる。
            if (command === 'auth' || command === 'login') {
              void openAuthentication();
              return true;
            }
            if (command === 'logout' || command === 'upgrade') {
              vscode.postMessage({ type: command, data: {} });
              return true;
            }
            if (command === 'account') {
              vscode.postMessage({ type: 'getAccountInfo', data: {} });
              return true;
            }
            if (command === 'export') {
              vscode.postMessage({
                type: 'exportSession',
                data: { text: input, sessionId: runtime.sessionId },
              });
              return true;
            }
            return false;
          }}
          contextUsageAlwaysVisible
          userMessageEditing
          cycleModeOnTab
          onUserMessageEditRequest={(turnIndex, content) => {
            // 【補足】過去のユーザーメッセージの「編集」が要求されたとき（userMessageEditing が有効）。
            // 編集対象のテキストを入力欄に入れて編集モード（editingMessage）にするだけで、
            // 実際の巻き戻し（rewind）は送信時の prepareSubmit で行う。
            // まだ処理待ち（queued）の送信済みプロンプトがある場合は、そちらを編集対象にする（blockId なし）。
            const queuedPrompt = latestSubmittedPromptRef.current;
            const queuedPromptForEdit =
              queuedPrompt &&
              queuedPrompt.sessionId === runtime.sessionId &&
              queuedPrompt.prompt !== content
                ? queuedPrompt
                : undefined;
            const editsQueuedPrompt = queuedPromptForEdit !== undefined;
            const editContent = queuedPromptForEdit
              ? queuedPromptForEdit.prompt
              : content;
            const target =
              transcriptBlocksRef.current.filter(isEditableUserBlock)[
                turnIndex
              ];
            if (!editsQueuedPrompt && !target) return false;
            composerRef.current?.clear({ text: true, tags: true });
            composerRef.current?.setText(editContent);
            composerRef.current?.focus?.();
            setEditingMessage({
              blockId: editsQueuedPrompt ? undefined : target?.id,
            });
            return true;
          }}
          onSessionChange={(event) => {
            // 【補足】送信イベントを追跡し、キューに積まれた（まだ処理されていない）最新のプロンプトを記録する。
            // 上の onUserMessageEditRequest で「キュー中のプロンプトの編集」を判定するのに使う。
            if (event.type === 'submit') {
              latestSubmittedPromptRef.current = event.queued
                ? { sessionId: event.sessionId, prompt: event.prompt }
                : undefined;
            } else if (
              latestSubmittedPromptRef.current?.sessionId === event.sessionId
            ) {
              latestSubmittedPromptRef.current = undefined;
            }
          }}
          messageTurnOutputs={['file']}
          onFileReviewOpen={openReviewDiff}
          onWorkspaceFileOpen={(path) =>
            vscode.postMessage({ type: 'openFile', data: { path } })
          }
          onInsightReportOpen={(path) =>
            vscode.postMessage({
              type: 'openInsightReport',
              data: { path },
            })
          }
          onTranscriptChange={updateTranscript}
          composerPlaceholders={{
            idle: t('composer.placeholder'),
          }}
          composerRef={composerRef}
          prepareSubmit={async (submission) => {
            // 【補足】プロンプト送信直前に web shell から呼ばれるフック。戻り値で送信内容を書き換えられる
            // （undefined なら変更なし、throw すると送信を中止してエラー表示）。2 つの役割がある:
            // A. メッセージ編集中なら、デーモンで会話を編集対象ターンの直前まで巻き戻す（rewind）。
            //    1. getRewindSnapshots でスナップショット一覧を取得。
            //    2. 対象ブロックの promptId に一致するスナップショットがちょうど 1 つあるか確認。
            //    3. rewindSession で巻き戻し（ファイルは戻さない: rewindFiles: false）。
            //    4. 巻き戻しイベントが会話ログに反映されるまで待つ（waitForRewindApplied）。
            // B. アクティブなエディタファイルを `@相対パス (selected lines a-b)` としてプロンプト先頭に付け、
            //    入力注釈（inputAnnotations）にファイル参照を追加する（既に言及済みなら付けない）。
            // MCP アプリからの送信（source === 'mcp-app'）はどちらも行わない。
            if (submission.source === 'mcp-app') return undefined;
            if (editingMessage) {
              const { blockId } = editingMessage;
              setEditingMessage(undefined);
              const sessionId = submission.sessionId ?? runtime.sessionId;
              if (!daemonClient || !sessionId) {
                throw new Error(t('composer.editUnavailable'));
              }
              const blocks = transcriptBlocksRef.current;
              const userBlocks = blocks.filter(isEditableUserBlock);
              const target =
                blockId === undefined
                  ? userBlocks.at(-1)
                  : userBlocks.find((block) => block.id === blockId);
              // The clear above is unconditional so no refusal can wedge the
              // next send, but a transient daemon failure has to re-arm the
              // edit: the message says "Please try again", and a retry that
              // skipped the rewind would append the edited text as a new turn
              // instead of replacing the original. Only permanent 4xx refusals
              // stay cleared, so a rewind that can never succeed cannot wedge
              // the composer again. Never `cancelMessageEditing` here — it
              // wipes the composer text the retry needs.
              // 日本語
              // 上の編集状態クリアは無条件に行うので、どんな拒否が起きても次の送信が詰まる（wedge）ことはない。
              // ただし一時的なデーモン障害の場合は編集状態を再セット（re-arm）する必要がある。エラーメッセージは
              // 「もう一度お試しください」と言うのに、再試行で巻き戻しが飛ばされると、編集後のテキストが元の
              // メッセージを置き換えずに新しいターンとして追加されてしまうからだ。恒久的な 4xx の拒否だけは
              // クリアしたままにして、決して成功しない巻き戻しで入力欄が再び詰まらないようにする。
              // ここで `cancelMessageEditing` を呼んではならない — 再試行に必要な入力欄のテキストまで消してしまう。
              // 【補足】セッションが切り替わっていたら再セットしない（別セッションに編集状態を持ち込まないため）。
              const rearmOnTransientFailure = (error: unknown) => {
                if (runtimeRef.current?.sessionId !== sessionId) return;
                if (error instanceof DaemonHttpError && error.status < 500) {
                  return;
                }
                setEditingMessage({ blockId });
              };
              let snapshots: Awaited<
                ReturnType<typeof daemonClient.getRewindSnapshots>
              >['snapshots'];
              try {
                ({ snapshots } =
                  await daemonClient.getRewindSnapshots(sessionId));
              } catch (err) {
                rearmOnTransientFailure(err);
                throw new Error(t('composer.editFailed'), { cause: err });
              }
              const matches =
                target?.promptId &&
                findDaemonRewindUserBlock(blocks, target.promptId)?.id ===
                  target.id
                  ? snapshots.filter(
                      (entry) => entry.daemonPromptId === target.promptId,
                    )
                  : [];
              const snapshot = matches.length === 1 ? matches[0] : undefined;
              // 【補足】スナップショットが見つからない場合の理由分け: すべてのスナップショットに daemonPromptId が無ければ
              // 「識別情報が使えない（古いデーモン等）」、そうでなければ「編集期限切れ（古すぎる/消えた）」とする。
              if (!snapshot || !target) {
                const reason =
                  snapshots.length > 0 &&
                  snapshots.every((entry) => !entry.daemonPromptId)
                    ? 'composer.editIdentityUnavailable'
                    : 'composer.editExpired';
                throw new Error(t(reason));
              }
              try {
                // No X-Qwen-Client-Id on purpose: the daemon registers a
                // session-bound id (`client_<uuid>`) at create/load that the
                // raw DaemonClient here never learns, and the extension's own
                // `vscode-<uuid>` is not registered either — sending it makes
                // the rewind 400 `invalid_client_id`. Like the host's other
                // session mutations (rename, delete), the rewind is
                // unattributed and still token-authenticated.
                // 日本語
                // 意図的に X-Qwen-Client-Id ヘッダーを付けていない。デーモンは作成/読み込み時にセッションに
                // 紐づく ID（`client_<uuid>`）を登録するが、ここで使う素の DaemonClient はその ID を知らない。
                // 拡張自身の `vscode-<uuid>` も登録されていないので、それを送ると巻き戻しが
                // 400 `invalid_client_id` になる。ホストの他のセッション変更操作（名前変更・削除）と同様、
                // 巻き戻しは送信元を特定しない（unattributed）が、トークンによる認証は行われている。
                await daemonClient.rewindSession(sessionId, snapshot.promptId, {
                  rewindFiles: false,
                });
              } catch (err) {
                rearmOnTransientFailure(err);
                throw new Error(t('composer.editFailed'), { cause: err });
              }
              clearInsight();
              // The daemon delivers `session.rewound` on the session stream,
              // which lands in the transcript store after the rewind HTTP
              // response resolves. Returning now would let the web shell add
              // its optimistic user message before the rewind event truncates
              // the transcript, and that late truncation would wipe the
              // message from the view. Skip the failure when the user has
              // navigated to another session — the send is cancelled on
              // switch and the transcript reloads from the daemon anyway.
              // 日本語
              // デーモンは `session.rewound` イベントをセッションのストリームで配信し、それは巻き戻しの
              // HTTP レスポンスが返った後に会話ログのストアに届く。ここですぐ return すると、web shell が
              // 楽観的に（optimistic）ユーザーメッセージを追加した後で巻き戻しイベントが会話ログを切り詰め、
              // その遅れた切り詰めでメッセージが画面から消えてしまう。ユーザーが別のセッションへ移動した場合は
              // 失敗扱いにしない — 切り替え時に送信はキャンセルされ、会話ログはどのみちデーモンから再読み込みされる。
              if (
                !(await waitForRewindApplied(
                  () => transcriptBlocksRef.current,
                  userBlocks.indexOf(target),
                )) &&
                runtimeRef.current?.sessionId === sessionId
              ) {
                throw new Error(t('composer.editSyncFailed'));
              }
            }

            if (!activeFile || !includeActiveFile) return undefined;
            // 【補足】ここから B: アクティブファイルの自動添付。Windows のパス区切り `\` を `/` に正規化して比較する。
            const normalizedFile = activeFile.filePath.replace(/\\/g, '/');
            // `workspaceCwd` is canonical — the daemon matches workspaces by
            // realpath — while `activeFile.filePath` is VS Code's raw
            // `uri.fsPath`, so in a symlinked folder the two sit in different
            // path spaces. Try both spellings: on a miss the strip silently
            // degrades to a bare basename, the prompt says `@foo.ts` instead
            // of `@src/foo.ts`, and the picker-annotation dedup below misses
            // with it.
            // 日本語
            // `workspaceCwd` は正規化済み（デーモンはワークスペースを realpath で照合する）だが、
            // `activeFile.filePath` は VS Code の生の `uri.fsPath` なので、シンボリックリンクされたフォルダでは
            // 両者が別のパス空間に属する。両方の表記を試す。一致しないと先頭除去が黙ってファイル名だけに
            // 退化し、プロンプトが `@src/foo.ts` ではなく `@foo.ts` になり、下のファイルピッカー注釈との
            // 重複判定も一緒に外れてしまう。
            // 【補足】`.filter((cwd): cwd is string => ...)` は型ガード付きの filter で、結果の型を string[] に絞る。
            const workspacePrefixes = [
              runtime.workspaceCwd,
              runtime.editorWorkspaceCwd,
            ]
              .filter((cwd): cwd is string => Boolean(cwd))
              .map((cwd) => cwd.replace(/\\/g, '/'));
            let relativePath = activeFile.fileName;
            for (const prefix of workspacePrefixes) {
              if (normalizedFile.startsWith(`${prefix}/`)) {
                relativePath = normalizedFile.slice(prefix.length + 1);
                break;
              }
            }
            const reference = `@${relativePath}`;
            const selectedLines = activeFile.selection
              ? ` (selected lines ${activeFile.selection.startLine}-${activeFile.selection.endLine})`
              : '';
            // Mention annotations carry the workspace-relative path the
            // file picker produced, so compare in both path spaces.
            // メンション注釈はファイルピッカーが生成したワークスペース相対パスを持つので、両方のパス空間で比較する。
            const alreadyIncluded = submission.inputAnnotations.some(
              (annotation) =>
                annotation.reference.value === activeFile.filePath ||
                annotation.reference.value === relativePath,
            );
            // Bounded match: `@editor.ts` must not suppress a typed
            // `@editor.tsx` mention of a sibling file.
            // 境界付きの一致判定: `@editor.ts` が、ユーザーが入力した兄弟ファイル `@editor.tsx` の
            // メンションを誤って「言及済み」と判定してはならない（完全一致か、後ろに空白が続く場合のみ）。
            const mentionsReference =
              submission.prompt === reference ||
              submission.prompt.startsWith(`${reference} `);
            const prefix =
              alreadyIncluded || mentionsReference
                ? ''
                : `${reference}${selectedLines} `;
            const prompt = `${prefix}${submission.prompt}`;
            // 【補足】プロンプト先頭に prefix を足したぶん、既存の注釈の文字位置（start/end）を後ろにずらす。
            // その後、まだ含まれていなければ先頭にアクティブファイルの参照注釈を追加する。
            const inputAnnotations = submission.inputAnnotations.map(
              (annotation) =>
                prefix
                  ? {
                      ...annotation,
                      start: annotation.start + prefix.length,
                      end: annotation.end + prefix.length,
                    }
                  : annotation,
            );
            if (!alreadyIncluded) {
              inputAnnotations.unshift({
                type: 'reference',
                start: 0,
                end: reference.length,
                text: reference,
                reference: {
                  id: `vscode-active-file:${activeFile.filePath}`,
                  kind: 'file',
                  label: activeFile.fileName,
                  value: activeFile.filePath,
                  metadata: {
                    path: activeFile.filePath,
                    selection: activeFile.selection,
                  },
                  serialized: reference,
                },
              });
            }
            return {
              prompt,
              inputAnnotations,
            };
          }}
          // 【補足】renderComposerHeader: 編集モード中だけ入力欄の上に「編集中」とキャンセルボタンを表示する。
          // renderComposerToolbarStart: ツールバー左端に「ファイル添付」ボタンと、アクティブファイルの
          // 添付 ON/OFF トグルを描画する（現在のモデル ID もここで受け取って記録しておく）。
          renderComposerHeader={() =>
            editingMessage ? (
              <div
                style={{
                  display: 'flex',
                  minWidth: 0,
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 8,
                  color: 'var(--vscode-descriptionForeground)',
                  fontSize: 12,
                }}
              >
                <span
                  style={{
                    minWidth: 0,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {t('composer.editing')}
                </span>
                <button
                  type="button"
                  className="qwen-vscode-toolbar-button"
                  title={t('composer.cancelEditing')}
                  aria-label={t('composer.cancelEditing')}
                  onClick={cancelMessageEditing}
                  style={{
                    display: 'inline-flex',
                    width: 22,
                    height: 22,
                    flex: '0 0 22px',
                    alignItems: 'center',
                    justifyContent: 'center',
                    padding: 0,
                    border: 0,
                    borderRadius: 4,
                    background: 'transparent',
                    color: 'inherit',
                    cursor: 'pointer',
                  }}
                >
                  <X size={13} aria-hidden="true" />
                </button>
              </div>
            ) : null
          }
          renderComposerToolbarStart={({ disabled, currentModel }) => {
            currentModelIdRef.current = currentModel || undefined;
            return (
              <span className="qwen-vscode-toolbar-start">
                <button
                  type="button"
                  className="qwen-vscode-toolbar-button"
                  title={t('composer.addContext')}
                  aria-label={t('composer.addContext')}
                  disabled={disabled}
                  onClick={() =>
                    vscode.postMessage({ type: 'attachFile', data: {} })
                  }
                  style={{
                    display: 'inline-flex',
                    width: 28,
                    height: 28,
                    flex: '0 0 28px',
                    alignItems: 'center',
                    justifyContent: 'center',
                    padding: 0,
                    border: 0,
                    borderRadius: 6,
                    color: 'var(--agent-gray-500)',
                    background: 'transparent',
                    opacity: disabled ? 0.45 : 1,
                    cursor: disabled ? 'default' : 'pointer',
                  }}
                >
                  <Plus size={16} strokeWidth={1.75} aria-hidden="true" />
                </button>
                {activeFile && (
                  <button
                    type="button"
                    className="qwen-vscode-toolbar-button qwen-vscode-active-file"
                    title={`${includeActiveFile ? t('context.included') : t('context.excluded')}: ${activeFile.filePath}`}
                    aria-label={
                      includeActiveFile
                        ? t('context.exclude')
                        : t('context.include')
                    }
                    onClick={() => setIncludeActiveFile((current) => !current)}
                    style={{
                      display: 'inline-flex',
                      minWidth: 28,
                      maxWidth: 'min(150px, 38vw)',
                      height: 28,
                      alignItems: 'center',
                      gap: 4,
                      overflow: 'hidden',
                      padding: '0 7px',
                      border: 0,
                      borderRadius: 6,
                      color: 'var(--agent-gray-500)',
                      background: 'transparent',
                      opacity: includeActiveFile ? 1 : 0.5,
                      cursor: 'pointer',
                    }}
                  >
                    <FileText
                      size={15}
                      strokeWidth={1.75}
                      aria-hidden="true"
                      style={{ flex: '0 0 auto' }}
                    />
                    <span className="qwen-vscode-active-file-label">
                      {activeFile.selection
                        ? `${activeFile.selection.endLine - activeFile.selection.startLine + 1} lines selected`
                        : activeFile.fileName}
                    </span>
                  </button>
                )}
              </span>
            );
          }}
        />
      )}
      {accountInfo && (
        <div
          role="presentation"
          onClick={() => setAccountInfo(undefined)}
          style={{
            position: 'absolute',
            inset: 0,
            zIndex: 1100,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: 12,
            background: 'rgba(0, 0, 0, 0.45)',
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="qwen-account-info-title"
            onClick={(event) => event.stopPropagation()}
            style={{
              display: 'flex',
              width: 'min(480px, 100%)',
              maxHeight: 'min(480px, calc(100% - 24px))',
              flexDirection: 'column',
              overflow: 'hidden',
              border: '1px solid var(--vscode-widget-border)',
              borderRadius: 6,
              background: 'var(--vscode-editorWidget-background)',
              color: 'var(--vscode-editorWidget-foreground)',
              boxShadow: '0 8px 24px rgba(0, 0, 0, 0.35)',
            }}
          >
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                padding: '10px 12px',
                borderBottom: '1px solid var(--vscode-widget-border)',
              }}
            >
              <strong id="qwen-account-info-title" style={{ flex: 1 }}>
                {t('account.title')}
              </strong>
              <button
                type="button"
                title={t('common.close')}
                aria-label={t('common.close')}
                onClick={() => setAccountInfo(undefined)}
                style={{
                  display: 'inline-flex',
                  width: 22,
                  height: 22,
                  alignItems: 'center',
                  justifyContent: 'center',
                  padding: 0,
                  border: 0,
                  borderRadius: 3,
                  background: 'transparent',
                  color: 'inherit',
                  cursor: 'pointer',
                }}
              >
                <X size={14} aria-hidden="true" />
              </button>
            </div>
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'max-content minmax(0, 1fr)',
                gap: '8px 14px',
                overflow: 'auto',
                padding: 12,
                fontSize: 12,
              }}
            >
              {accountInfo.error ? (
                <>
                  <span
                    style={{ color: 'var(--vscode-descriptionForeground)' }}
                  >
                    {t('account.error')}
                  </span>
                  <span style={{ color: 'var(--vscode-errorForeground)' }}>
                    {accountInfo.error}
                  </span>
                </>
              ) : (
                <>
                  <span
                    style={{ color: 'var(--vscode-descriptionForeground)' }}
                  >
                    {t('account.authType')}
                  </span>
                  <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
                    {accountInfo.authType || t('account.unknown')}
                  </span>
                  {accountInfo.envKey && (
                    <>
                      <span
                        style={{ color: 'var(--vscode-descriptionForeground)' }}
                      >
                        {t('account.envKey')}
                      </span>
                      <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
                        {accountInfo.envKey}
                      </span>
                    </>
                  )}
                  {accountInfo.baseUrl && (
                    <>
                      <span
                        style={{ color: 'var(--vscode-descriptionForeground)' }}
                      >
                        {t('account.baseUrl')}
                      </span>
                      <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
                        {accountInfo.baseUrl}
                      </span>
                    </>
                  )}
                  {accountInfo.modelId && (
                    <>
                      <span
                        style={{ color: 'var(--vscode-descriptionForeground)' }}
                      >
                        {t('account.model')}
                      </span>
                      <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
                        {accountInfo.modelId}
                      </span>
                    </>
                  )}
                </>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
