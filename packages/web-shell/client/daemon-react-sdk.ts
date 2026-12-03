/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Daemon React bindings owned by `@qwen-code/web-shell`.
 *
 * React bindings for the Qwen Code daemon process.
 * Provides context Providers, hooks, types, and constants
 * for building UIs that connect to and interact with the daemon.
 *
 * 日本語
 * `@qwen-code/web-shell` が所有する daemon 用 React バインディング。
 * Qwen Code の daemon プロセス向けの React バインディングで、daemon に接続して
 * やり取りする UI を作るためのコンテキスト Provider、フック、型、定数を提供する。
 *
 * @example
 * ```tsx
 * import {
 *   DaemonSessionProvider,
 *   DaemonWorkspaceProvider,
 *   useConnection,
 *   useStreamingState,
 * } from '@qwen-code/web-shell';
 * ```
 */

// 【補足】このファイルの役割: パッケージの公開サブパス `@qwen-code/web-shell/daemon-react-sdk`
// （../package.json の exports、../vite.config.ts / ../vitest.config.ts のエイリアス）の入口。
// 実体は ./daemon/index.ts（さらに ./daemon/session・./daemon/workspace）にあり、ここでは
// `useDaemonXxx as useXxx` のように短い公開名へ付け替えて再エクスポートするだけ。
// 利用例: ./components/extensions/ExtensionsManagerPage.tsx、
// ./components/workspace-agents/agents-route.tsx がこのサブパスから import する。
// 各エクスポートの 1 行 JSDoc は、エディターの補完やドキュメント生成で表示される説明。
// 【補足】`export { a as b } from '...'` は import せずに名前を変えて中継する ESM 構文。

// ── Providers ─────────────────────────────────────────────────────
// ── プロバイダー（Provider） ──

/**
 * Wraps children with session-level daemon context.
 * Manages a single conversation session: transcript, streaming state,
 * prompt submission, and permission handling.
 *
 * 日本語
 * 子要素をセッション単位の daemon コンテキストで包む。1 つの会話セッション（transcript、
 * ストリーミング状態、プロンプト送信、権限処理）を管理する。
 */
export { DaemonSessionProvider } from './daemon/index.js';

/**
 * Default transcript block-count window applied by `DaemonSessionProvider`
 * when no `maxBlocks` prop is given. Exported so UI surfaces can reference
 * the provider default instead of hard-coding a copy that can drift.
 *
 * 日本語
 * `maxBlocks` prop が指定されないときに `DaemonSessionProvider` が適用する、transcript の
 * ブロック数の既定上限。UI 側が、ずれる恐れのあるコピーをハードコードせずにプロバイダーの
 * 既定値を参照できるようにエクスポートしている。
 * 【補足】実体は ./daemon/session/DaemonSessionProvider.tsx の DEFAULT_MAX_BLOCKS（50_000）。
 */
export { DEFAULT_MAX_BLOCKS as DAEMON_SESSION_DEFAULT_MAX_BLOCKS } from './daemon/session/index.js';

/**
 * Wraps children with workspace-level daemon context.
 * Provides access to cross-session resources: tools, skills, MCP servers,
 * memory, agents, and file system operations.
 *
 * 日本語
 * 子要素をワークスペース単位の daemon コンテキストで包む。セッションをまたぐリソース
 * （ツール、スキル、MCP サーバー、メモリー、エージェント、ファイルシステム操作）へのアクセスを提供する。
 * 【補足】通常は DaemonWorkspaceProvider の内側に DaemonSessionProvider を入れ子にして使う。
 */
export { DaemonWorkspaceProvider } from './daemon/index.js';

// ── Core Hooks ────────────────────────────────────────────────────
// ── 中核フック ──

/** Send prompts, cancel requests, and submit permission responses. （プロンプト送信、リクエストの取り消し、権限要求への応答を行う） */
export { useDaemonActions as useActions } from './daemon/index.js';

/** Connection status, capabilities, and model info. （接続状態、機能（capabilities）、モデル情報） */
export { useDaemonConnection as useConnection } from './daemon/index.js';

/** Current session metadata (id, model, approval mode). （現在のセッションのメタデータ（id、モデル、承認モード）） */
export { useDaemonSession as useSession } from './daemon/index.js';

/** Classified session notices for host-owned UI such as toast or banners. （ホスト側 UI（トーストやバナーなど）向けに分類されたセッション通知） */
export { useDaemonSessionNotices as useSessionNotices } from './daemon/index.js';

export { useDaemonSessionOwnerGuard } from './daemon/index.js';

/** Streaming state: `'idle' | 'thinking' | 'responding'`. （ストリーミング状態） */
// 【注意: 実装との差異】実際の DaemonStreamingState（./daemon/session/selectors.ts）には
// 'waiting' も含まれる（下の型エクスポートの JSDoc の方が正確）。
export { useDaemonStreamingState as useStreamingState } from './daemon/index.js';

// ── Permission Hooks ──────────────────────────────────────────────
// ── 権限関連フック ──

/** All unresolved permission requests in the current transcript. （現在の transcript 内の未解決の権限要求すべて） */
export { useDaemonPendingPermissions as usePendingPermissions } from './daemon/index.js';

// ── Todo Hooks ────────────────────────────────────────────────────
// ── Todo 関連フック ──

/** The currently active (most relevant) todo list. （現在アクティブな（最も関連性の高い）Todo リスト） */
export { useDaemonActiveTodoList as useActiveTodoList } from './daemon/index.js';

// ── Resource Hooks ────────────────────────────────────────────────
// ── リソース関連フック ──

/** List and inspect configured agents. （設定済みエージェントの一覧取得と詳細参照） */
export { useDaemonAgents as useAgents } from './daemon/index.js';

/** Authentication state for the daemon connection. （daemon 接続の認証状態） */
export { useDaemonAuth as useAuth } from './daemon/index.js';

/** Channel catalog, configuration, lifecycle, and pairing management. （チャネルのカタログ、設定、ライフサイクル、ペアリング管理） */
export { useDaemonChannels as useChannels } from './daemon/index.js';

/** A workspace's Channel event journal, polled while enabled. （ワークスペースのチャネルイベント記録。有効な間はポーリングする） */
export { useDaemonChannelEvents as useChannelEvents } from './daemon/index.js';

/** Language diagnostics (errors, warnings) from the workspace. （ワークスペースの言語診断（エラー、警告）） */
export { useDaemonDiagnostics as useDiagnostics } from './daemon/index.js';

/** Workspace file operations: glob, read, write, edit, stat, listDirectory. （ワークスペースのファイル操作: glob、読み取り、書き込み、編集、stat、ディレクトリ一覧） */
export { useDaemonFiles as useFiles } from './daemon/index.js';

/** Run glob queries against the workspace file system. （ワークスペースのファイルシステムに対して glob 検索を実行する） */
export { useDaemonGlob as useGlob } from './daemon/index.js';

/** MCP server status, tools, and management operations. （MCP サーバーの状態、ツール、管理操作） */
export { useDaemonMcp as useMcp } from './daemon/index.js';

/** Memory files (CLAUDE.md etc.) stored in the workspace. （ワークスペースに保存されたメモリーファイル（CLAUDE.md など）） */
export { useDaemonMemory as useMemory } from './daemon/index.js';

/** Generic SWR-style resource fetcher for daemon REST endpoints. （daemon の REST エンドポイント用の汎用 SWR 風リソース取得フック） */
export { useDaemonResource as useResource } from './daemon/index.js';

/**
 * List daemon sessions (workspace-level). Switch/new/release actions require
 * a nested `DaemonSessionProvider` — they are `undefined` without one.
 *
 * 日本語
 * daemon セッションの一覧（ワークスペース単位）。切り替え/新規作成/解放の操作には内側に
 * `DaemonSessionProvider` が必要で、無い場合それらは `undefined` になる。
 */
export { useDaemonSessions as useSessions } from './daemon/index.js';

/** Available slash-command skills. （利用可能なスラッシュコマンドのスキル） */
export { useDaemonSkills as useSkills } from './daemon/index.js';

/** Consolidated daemon status report (`GET /daemon/status`). （daemon の統合ステータスレポート（`GET /daemon/status`）） */
export { useDaemonStatusReport as useStatusReport } from './daemon/index.js';
/** Options for `useStatusReport` (detail level + resource load flags). （`useStatusReport` のオプション（詳細度 + リソース読み込みフラグ）） */
export type { DaemonStatusReportOptions as StatusReportOptions } from './daemon/index.js';

/** Aggregate token-usage dashboard (`GET /usage/dashboard`). （トークン使用量の集計ダッシュボード（`GET /usage/dashboard`）） */
export { useDaemonUsageDashboard as useUsageDashboard } from './daemon/index.js';
/** Options for `useUsageDashboard` (heatmap window + resource load flags). （`useUsageDashboard` のオプション（ヒートマップ期間 + リソース読み込みフラグ）） */
export type { DaemonUsageDashboardOptions as UsageDashboardOptions } from './daemon/index.js';

/** Registered tools and their configuration. （登録済みツールとその設定） */
export { useDaemonTools as useTools } from './daemon/index.js';

/** Workspace settings (read/write). （ワークスペース設定（読み書き）） */
export { useDaemonSettings as useSettings } from './daemon/index.js';
export { useDaemonProviders as useProviders } from './daemon/index.js';

// ── Workspace Hooks ───────────────────────────────────────────────
// ── ワークスペース関連フック ──

/** Workspace context value (file ops, directory listing). （ワークスペースのコンテキスト値（ファイル操作、ディレクトリ一覧）） */
export { useDaemonWorkspace as useWorkspace } from './daemon/index.js';

/** Workspace-level actions (create session, switch model, etc.). （ワークスペース単位の操作（セッション作成、モデル切り替えなど）） */
export { useDaemonWorkspaceActions as useWorkspaceActions } from './daemon/index.js';

/** Like `useWorkspace()` but returns null when outside a WorkspaceProvider. （`useWorkspace()` と同様だが、WorkspaceProvider の外では null を返す） */
export { useOptionalDaemonWorkspace as useOptionalWorkspace } from './daemon/index.js';

/** Workspace-level event signals (memory/agents/tools/settings/mcp/extensions version counters). （ワークスペース単位のイベントシグナル（memory/agents/tools/settings/mcp/extensions のバージョンカウンター）） */
export { useDaemonWorkspaceEventSignals as useWorkspaceEventSignals } from './daemon/index.js';

// ── Transcript Hooks (low-level) ──────────────────────────────────
// ── transcript 関連フック（低レベル） ──

/** Raw transcript blocks from the SSE stream. For custom message conversion. （SSE ストリーム由来の生の transcript ブロック。独自のメッセージ変換用） */
export { useDaemonTranscriptBlocks as useTranscriptBlocks } from './daemon/session/index.js';

/** Load older persisted transcript pages for the active session. （アクティブなセッションの、永続化済みの古い transcript ページを読み込む） */
export { useDaemonTranscriptHistory as useTranscriptHistory } from './daemon/session/index.js';

/** Full transcript state including block index and progress tracking. （ブロック索引と進捗追跡を含む transcript の完全な状態） */
export { useDaemonTranscriptState as useTranscriptState } from './daemon/session/index.js';

/** Direct access to the transcript store (subscribe, getSnapshot). （transcript ストアへの直接アクセス（subscribe、getSnapshot）） */
export { useDaemonTranscriptStore as useTranscriptStore } from './daemon/session/index.js';

/** Headless session-wide turn metadata and historical-page state. （UI を持たない、セッション全体のターンのメタデータと過去ページの状態） */
export { useDaemonTurnNavigationState as useTurnNavigationState } from './daemon/session/index.js';

/** Direct access to the session-wide turn navigation external store. （セッション全体のターンナビゲーション用外部ストアへの直接アクセス） */
export { useDaemonTurnNavigationStore as useTurnNavigationStore } from './daemon/session/index.js';

/** Low-level prompt lifecycle status (queued, streaming, idle). （低レベルのプロンプトライフサイクル状態（キュー待ち、ストリーミング中、待機）） */
export { useDaemonPromptStatus as usePromptStatus } from './daemon/session/index.js';

/** Server-pushed prompt follow-up suggestions for daemon-backed UIs. （daemon を使う UI 向けに、サーバーから送られるプロンプトのフォローアップ提案） */
export { useDaemonFollowupSuggestion } from './daemon/index.js';

/** Notifies when the daemon drains browser-queued messages into the running turn. （ブラウザ側でキューに積んだメッセージを daemon が実行中のターンへ取り込んだときに通知する） */
export { useDaemonMidTurnInjected } from './daemon/index.js';

/** Notifies when the daemon's pending prompt queue changes (added/started/completed). （daemon の保留中プロンプトキューが変化した（追加/開始/完了）ときに通知する） */
export {
  getPendingPromptVersion,
  getPendingPromptEvents,
  consumePendingPromptEvents,
  subscribePendingPromptEvents,
  subscribePendingPromptVersion,
} from './daemon/index.js';

// ── Constants ─────────────────────────────────────────────────────
// ── 定数のエクスポート ──

/** Ordered list of approval modes for cycling: `['auto', 'suggest', 'ask']`. （順番に切り替えるための承認モードの順序付き一覧） */
// 【注意: 実装との差異】実際の値は SDK の PERMISSION_MODES（'plan', 'default', 'auto-edit',
// 'auto', 'yolo'）であり、上の JSDoc の `['auto', 'suggest', 'ask']` は古い記述と思われる。
export { DAEMON_APPROVAL_MODES } from './daemon/index.js';

/** HTTP statuses that mean the requested daemon session no longer exists. （要求した daemon セッションがもう存在しないことを意味する HTTP ステータスかを判定する） */
export { isMissingSessionHttpStatus } from './daemon/index.js';

/** Canonical Agent (sub-agent) tool name + predicate for permission UIs. （正規の Agent（サブエージェント）ツール名と、権限 UI 向けの判定関数） */
export { AGENT_TOOL_NAME, isAgentTool } from './constants/toolNames.js';

// ── Types: Connection & Session ───────────────────────────────────
// ── 型: 接続とセッション ──

export type {
  /** Full connection state: status, session id, models, context, capabilities. （接続の完全な状態: ステータス、セッション id、モデル、コンテキスト、機能） */
  DaemonConnectionState,
  /** Connection lifecycle: `'idle' | 'connecting' | 'connected' | 'disconnected' | 'error'`. （接続のライフサイクル） */
  DaemonConnectionStatus,
  /** Latest main-conversation token usage reported by the daemon. （daemon が報告した、メイン会話の最新トークン使用量） */
  DaemonTokenUsage,
  /** Model descriptor: id, display label, context window size. （モデルの記述子: id、表示ラベル、コンテキストウィンドウサイズ） */
  DaemonModelInfo,
  /** Explicit workspace, standalone, or Live product session context. （明示的なワークスペース / スタンドアロン / Live の製品セッションコンテキスト） */
  DaemonProductSessionContext,
  /** Standalone working-directory and create-recovery state. （スタンドアロンの作業ディレクトリと、作成時の復旧状態） */
  DaemonStandaloneConnectionState,
  /** Classified notice category for host-owned UI routing. （ホスト側 UI の振り分け用に分類された通知カテゴリ） */
  DaemonNoticeCategory,
  /** Fine-grained operation associated with a session notice. （セッション通知に関連付けられた細かい操作種別） */
  DaemonNoticeOperation,
  /** Notice severity. （通知の重大度） */
  DaemonNoticeSeverity,
  /** Slash-command descriptor with name, description, and argument hint. （スラッシュコマンドの記述子（名前、説明、引数のヒント）） */
  DaemonCommandInfo,
  /** All session-level actions: prompt, cancel, permission, model, session management. （セッション単位の全操作: プロンプト、取り消し、権限、モデル、セッション管理） */
  DaemonSessionActions,
  /** Internal session context value (store + connection + actions). （内部用のセッションコンテキスト値（ストア + 接続 + 操作）） */
  DaemonSessionContextValue,
  /** Structured session notice emitted outside the transcript. （transcript の外で発行される構造化されたセッション通知） */
  DaemonSessionNotice,
  /** Props accepted by `<DaemonSessionProvider>`. （`<DaemonSessionProvider>` が受け取る props） */
  DaemonSessionProviderProps,
  DaemonTranscriptHistory,
  DaemonProvisionalTurn,
  DaemonSelectedTurnState,
  DaemonTurnIndexPage,
  DaemonTurnLocation,
  DaemonTurnNavigationError,
  DaemonTurnNavigationSnapshot,
  DaemonTurnNavigationStore,
  HistoricalTranscriptPage,
  HistoricalTranscriptRange,
  TranscriptBoundary,
  /** Streaming lifecycle: `'idle' | 'waiting' | 'responding' | 'thinking'`. （ストリーミングのライフサイクル） */
  DaemonStreamingState,
  /** Prompt submission status: `'idle' | 'waiting' | 'streaming'`. （プロンプト送信状態） */
  DaemonPromptStatus,
  DaemonReasoningControls,
  DaemonWorkflowMode,
  DaemonWorkflowModeStatus,
  /** Hook return value for daemon follow-up suggestions. （daemon のフォローアップ提案フックの戻り値） */
  UseDaemonFollowupSuggestionReturn,
  /** Image attachment (base64 data + MIME type) for prompt submission. （プロンプト送信用の画像添付（base64 データ + MIME タイプ）） */
  DaemonPromptImage,
  /** Text file attachment (name + text content) for prompt submission. （プロンプト送信用のテキストファイル添付（名前 + テキスト内容）） */
  DaemonPromptFile,
  /** Permission approval level: `'plan' | 'default' | 'auto-edit' | 'auto' | 'yolo'`. （権限の承認レベル） */
  DaemonApprovalMode,
  DaemonAuthProviderBaseUrlOption,
  DaemonAuthProviderCatalog,
  DaemonAuthProviderDescriptor,
  DaemonAuthProviderInstallRequest,
  DaemonAuthProviderInstallResult,
  DaemonModelProviderRuntimeSyncResult,
  DaemonAuthProviderModel,
  DaemonContextCategoryBreakdown,
  DaemonContextMemoryDetail,
  DaemonContextSkillDetail,
  DaemonContextToolDetail,
  DaemonSessionContextUsage,
  DaemonSessionContextUsageStatus,
  DaemonSessionOwnerGuard,
  DaemonSessionOwnerSnapshot,
  /** Per-model API and token metrics within a stats response. （stats 応答内のモデル別 API・トークン指標） */
  DaemonSessionStatsModelMetrics,
  /** Per-subagent token metrics within a stats response. （stats 応答内のサブエージェント別トークン指標） */
  DaemonSessionStatsSource,
  /** Structured session statistics from `GET /session/:id/stats`. （`GET /session/:id/stats` から得る構造化されたセッション統計） */
  DaemonSessionStatsStatus,
  /** Per-tool call count, success/fail, and duration within a stats response. （stats 応答内のツール別の呼び出し回数、成功/失敗、所要時間） */
  DaemonSessionStatsToolByName,
  /** Options for pending prompt queue actions scoped to a session. （セッションに限定した保留中プロンプトキュー操作のオプション） */
  PendingPromptActionOptions,
  /** Options for `sendPrompt()`: optimistic message, image attachments. （`sendPrompt()` のオプション: 楽観的（optimistic）表示用メッセージ、画像添付） */
  SendPromptOptions,
  /** Options for non-blocking `submitPrompt()`. （ノンブロッキングな `submitPrompt()` のオプション） */
  SubmitPromptOptions,
  /** Result of non-blocking `submitPrompt()`: the daemon-assigned promptId. （ノンブロッキングな `submitPrompt()` の結果: daemon が割り当てた promptId） */
  SubmitPromptResult,
} from './daemon/index.js';

// ── Types: Todos ─────────────────────────────────────────────────
// ── 型: Todo に関する型 ──

export type {
  /** Single item in a todo list: id, content, status, priority. （Todo リストの 1 項目: id、内容、状態、優先度） */
  DaemonTodoItem,
  /** Complete todo list: title, items, associated tool call block. （Todo リスト全体: タイトル、項目、関連するツール呼び出しブロック） */
  DaemonTodoList,
  /** Todo priority level: `'low' | 'medium' | 'high'`. （Todo の優先度） */
  DaemonTodoPriority,
  /** Todo item status: `'pending' | 'in_progress' | 'completed'`. （Todo 項目の状態） */
  DaemonTodoStatus,
} from './daemon/index.js';

// ── Types: Workspace ─────────────────────────────────────────────
// ── 型: ワークスペース ──

export type {
  /** All workspace-level actions: MCP, tools, memory, agents, files, auth. （ワークスペース単位の全操作: MCP、ツール、メモリー、エージェント、ファイル、認証） */
  DaemonWorkspaceActions,
  DaemonChannelPairingActions,
  DaemonChannelsResource,
  DaemonChannelObservedContacts,
  /** Internal workspace context value (client + actions + status + error). （内部用のワークスペースコンテキスト値（クライアント + 操作 + 状態 + エラー）） */
  DaemonWorkspaceContextValue,
  /** Props accepted by `<DaemonWorkspaceProvider>`. （`<DaemonWorkspaceProvider>` が受け取る props） */
  DaemonWorkspaceProviderProps,
  /** Workspace connection lifecycle: `'idle' | 'connecting' | 'connected' | 'error'`. （ワークスペース接続のライフサイクル） */
  DaemonWorkspaceStatus,
  /** Options for resource hooks: `{ autoLoad?, enabled? }`. （リソースフックのオプション） */
  DaemonResourceOptions,
  /** Resource fetch result: `{ data, loading, error, reload() }`. （リソース取得結果） */
  ResourceResult,
  /** Resource state snapshot: `{ data, loading, error }`. （リソース状態のスナップショット） */
  ResourceState,
} from './daemon/index.js';

// ── Types: Filesystem & Glob ─────────────────────────────────────
// ── 型: ファイルシステムと glob ──

export type {
  /** Single entry in a directory listing: name, kind, ignored status. （ディレクトリ一覧の 1 エントリ: 名前、種類、無視（ignore）状態） */
  DaemonDirectoryEntry,
  /** Full directory listing: path, entries array, truncation flag. （ディレクトリ一覧全体: パス、エントリ配列、切り詰めフラグ） */
  DaemonDirectoryListing,
  /** File metadata: path, type, size, modification time. （ファイルのメタデータ: パス、種類、サイズ、更新時刻） */
  DaemonFileStat,
  /** Options for glob queries: maxResults, includeIgnored, cwd. （glob 検索のオプション: maxResults、includeIgnored、cwd） */
  DaemonGlobOptions,
  /** Glob match result containing matched file paths. （一致したファイルパスを含む glob 結果） */
  DaemonGlobResult,
  /** One session's active `/goal`, as listed workspace-wide by the daemon. （daemon がワークスペース全体で列挙した、1 セッション分のアクティブな `/goal`） */
  DaemonGoal,
  /** The `GET /goals` payload: the goals plus a count of unreachable sessions. （`GET /goals` の応答本体: ゴール一覧と、到達できなかったセッション数） */
  DaemonGoalList,
  /** One `/autofix-pr` watch of a workspace's clone, as `status` lists it. （ワークスペースのクローンに対する `/autofix-pr` 監視 1 件（`status` が列挙する形）） */
  DaemonAutofixPrWatch,
  /** The `GET /autofix-pr/watches` payload. （`GET /autofix-pr/watches` の応答本体） */
  DaemonAutofixPrWatchList,
  /** A durable scheduled task (cron) as returned by the daemon. （daemon が返す永続的なスケジュールタスク（cron）） */
  DaemonScheduledTask,
  /** Summary of a gated task's recent gate runs. （ゲート付きタスクの最近のゲート実行の要約） */
  DaemonScheduledTaskGateStatus,
  /** One recorded fire in a scheduled task's run history. （スケジュールタスクの実行履歴に記録された 1 回の起動） */
  DaemonScheduledTaskRun,
  /** Request body for creating a scheduled task. （スケジュールタスク作成用のリクエスト本体） */
  DaemonCreateScheduledTaskRequest,
  /** Partial-update body for a scheduled task. （スケジュールタスクの部分更新用の本体） */
  DaemonUpdateScheduledTaskRequest,
  /** Memory file scope: `'workspace' | 'global'`. （メモリーファイルのスコープ） */
  DaemonContextFileScope,
} from './daemon/index.js';

// ── Types: Sessions, Agents, Tools, MCP, Memory ──────────────────
// ── 型: セッション、エージェント、ツール、MCP、メモリー ──

export type {
  /** Session list entry: id, title, timestamps, client count, active prompt flag. （セッション一覧のエントリ: id、タイトル、タイムスタンプ、クライアント数、実行中プロンプトの有無） */
  DaemonSessionSummary,
  /** Daemon status report envelope from `GET /daemon/status`. （`GET /daemon/status` のステータスレポート外枠（envelope）） */
  DaemonStatusReport,
  /** Status report detail level: `'summary' | 'full'`. （ステータスレポートの詳細度） */
  DaemonStatusReportDetail,
  /** One triage finding in the daemon status rollup. （daemon ステータス集計内のトリアージ所見 1 件） */
  DaemonStatusReportIssue,
  /** Overall daemon health rollup: `'ok' | 'warning' | 'error'`. （daemon 全体の健全性集計） */
  DaemonStatusReportLevel,
  /** Per-section workspace diagnostics in a `detail=full` report. （`detail=full` レポート内のセクション別ワークスペース診断） */
  DaemonStatusReportSection,
  /** Per-session diagnostics row in a `detail=full` report. （`detail=full` レポート内のセッション別診断行） */
  DaemonStatusReportSession,
  /** One time-bucketed sample in the Daemon Status metrics series (charts). （Daemon Status の指標系列（グラフ用）における時間区切りのサンプル 1 件） */
  DaemonMetricsSeriesBucket,
  /** Usage-dashboard summary window: `today` | `week` (7D) | `month` (30D). （使用量ダッシュボードの集計期間） */
  DaemonUsageRange,
  /** Aggregate token-usage dashboard payload (`GET /usage/dashboard`). （トークン使用量の集計ダッシュボードの応答本体（`GET /usage/dashboard`）） */
  DaemonUsageDashboard,
  /** Flattened summary totals in the usage dashboard. （使用量ダッシュボードの平坦化された合計値） */
  DaemonUsageDashboardTotals,
  /** One model's token share of the range. （期間内での 1 モデルのトークン占有率） */
  DaemonUsageModelShare,
  /** One skill's invocation count over the range. （期間内での 1 スキルの呼び出し回数） */
  DaemonUsageSkillCall,
  /** One day's tokens + sessions for the daily charts. （日次グラフ用の 1 日分のトークン数 + セッション数） */
  DaemonUsageDailyPoint,
  /** One heatmap cell: tokens (intensity) + cache-read rate. （ヒートマップの 1 マス: トークン数（濃さ）+ キャッシュ読み取り率） */
  DaemonUsageHeatmapDay,
  /** Full agent detail including system prompt, tools, and run config. （システムプロンプト、ツール、実行設定を含むエージェントの完全な詳細） */
  DaemonWorkspaceAgentDetail,
  /** Agent list entry: name, description, level, model, builtin flag. （エージェント一覧のエントリ: 名前、説明、レベル、モデル、組み込みフラグ） */
  DaemonWorkspaceAgentSummary,
  DaemonWorkspaceGenerationEvent,
  /** MCP server status: name, transport, connection state, disabled reason. （MCP サーバーの状態: 名前、トランスポート、接続状態、無効化理由） */
  DaemonWorkspaceMcpServerStatus,
  /** Single MCP tool: name, description, JSON schema, validity. （MCP ツール 1 件: 名前、説明、JSON スキーマ、妥当性） */
  DaemonWorkspaceMcpToolStatus,
  /** All tools from a single MCP server. （1 つの MCP サーバーが提供する全ツール） */
  DaemonWorkspaceMcpToolsStatus,
  /** Single MCP resource: uri, name, title, mime type, size, description. （MCP リソース 1 件: uri、名前、タイトル、MIME タイプ、サイズ、説明） */
  DaemonWorkspaceMcpResourceStatus,
  /** All resources from a single MCP server. （1 つの MCP サーバーが提供する全リソース） */
  DaemonWorkspaceMcpResourcesStatus,
  /** Memory file entry: path, scope, byte size. （メモリーファイルのエントリ: パス、スコープ、バイトサイズ） */
  DaemonWorkspaceMemoryFile,
  /** Skill status: name, description, level, model-invocable flag. （スキルの状態: 名前、説明、レベル、モデルから呼び出し可能かのフラグ） */
  DaemonWorkspaceSkillStatus,
  /** Registered tool: name, displayName, description, enabled flag. （登録済みツール: 名前、表示名、説明、有効フラグ） */
  DaemonWorkspaceToolStatus,
  /** Individual setting descriptor returned by GET /workspace/settings. （GET /workspace/settings が返す個々の設定項目の記述子） */
  DaemonSettingDescriptor,
  /** Full settings response including schema, values, and warnings. （スキーマ、値、警告を含む設定の完全な応答） */
  DaemonWorkspaceSettingsStatus,
  /** Result of POST /workspace/settings. （POST /workspace/settings の結果） */
  DaemonSettingUpdateResult,
  /** Configured model providers returned by GET /workspace/providers. （GET /workspace/providers が返す設定済みモデルプロバイダー） */
  DaemonWorkspaceProvidersStatus,
  DaemonWorkspaceProviderStatus,
  DaemonWorkspaceProviderModel,
  DaemonChannelConfigFieldKind,
  DaemonChannelConfigFieldDescriptor,
  DaemonChannelConfigValueFieldDescriptor,
  DaemonChannelConfigPlainValueFieldDescriptor,
  DaemonChannelConfigEnumFieldDescriptor,
  DaemonChannelConfigNumberFieldDescriptor,
  DaemonChannelConfigObjectFieldDescriptor,
  DaemonChannelConfigNestedFieldDescriptor,
  DaemonChannelTypeDescriptor,
  DaemonChannelTypeCatalog,
  DaemonChannelRuntimeState,
  DaemonChannelSecretState,
  DaemonChannelInstanceSnapshot,
  DaemonChannelsSnapshot,
  DaemonChannelSecretUpdate,
  DaemonRevisionRequest,
  DaemonChannelUpsertRequest,
  DaemonChannelStartupRequest,
  DaemonChannelMutationResult,
  DaemonChannelPairingRequest,
  DaemonChannelPairingSubject,
  DaemonChannelPairingRequestsSnapshot,
  DaemonChannelPairingApprovalRequest,
  DaemonChannelPairingApprovalResult,
  DaemonChannelPairingApprovalsSnapshot,
  DaemonChannelPairingRevocationRequest,
  DaemonChannelPairingRevocationResult,
  /** Request/result for DELETE /workspace/models. （DELETE /workspace/models のリクエスト/結果） */
  DaemonModelDeleteRequest,
  DaemonModelDeleteResult,
} from './daemon/index.js';

// ── Types: SDK Transcript Blocks (low-level) ─────────────────────
// ── 型: SDK の transcript ブロック（低レベル） ──

export type {
  /** Shell output block: stdout/stderr text stream. （シェル出力ブロック: stdout/stderr のテキストストリーム） */
  DaemonShellTranscriptBlock,
  /** Status/error/debug informational block. （状態/エラー/デバッグ用の情報ブロック） */
  DaemonStatusTranscriptBlock,
  /** User, assistant, or thought text block (may be streaming). （ユーザー、アシスタント、思考（thought）のテキストブロック（ストリーミング中の場合あり）） */
  DaemonTextTranscriptBlock,
  /** Tool invocation block with preview, content, locations. （プレビュー、内容、位置情報を持つツール呼び出しブロック） */
  DaemonToolTranscriptBlock,
  /** Discriminated union of all transcript block types. （全 transcript ブロック型の判別可能ユニオン（discriminated union）） */
  DaemonTranscriptBlock,
  /** Block kind tag: `'user' | 'assistant' | 'thought' | 'tool' | 'shell' | 'permission' | 'status' | 'error' | 'debug'`. （ブロック種別タグ） */
  DaemonTranscriptBlockKind,
  /** Interactive question block (ask_user_question tool preview). （対話型の質問ブロック（ask_user_question ツールのプレビュー）） */
  DaemonTranscriptQuestion,
  /** Single option within a transcript question. （transcript の質問内の選択肢 1 件） */
  DaemonTranscriptQuestionOption,
  /** Configuration for the transcript reducer: maxBlocks, initial timestamp. （transcript リデューサーの設定: maxBlocks、初期タイムスタンプ） */
  DaemonTranscriptReducerOptions,
  /** Non-chat side state: current tool call, approval mode, progress, resync. （チャット以外の付随状態: 現在のツール呼び出し、承認モード、進捗、再同期） */
  DaemonTranscriptSidechannelState,
  /** Full transcript snapshot: blocks array, indexes, active IDs, sidechannel. （transcript の完全なスナップショット: ブロック配列、索引、アクティブ ID、付随状態） */
  DaemonTranscriptState,
  /** External store interface: getSnapshot, subscribe, dispatch, reset. （外部ストアのインターフェース: getSnapshot、subscribe、dispatch、reset） */
  DaemonTranscriptStore,
} from '@qwen-code/sdk/daemon';
