/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: デーモン（`qwen serve`）と ACP 子プロセス（`qwen --acp`）、
// および HTTP/SDK クライアントの間で共有される「状態（status）診断」と「制御（control）」の
// ワイヤ形式（JSON の型）と ext メソッド名の定数をまとめた契約ファイル。
// - SERVE_STATUS_EXT_METHODS: 読み取り専用の状態取得 ext メソッド名（qwen/status/...）
// - SERVE_CONTROL_EXT_METHODS: 状態を変更する制御 ext メソッド名（qwen/control/...）
// - Serve*Status 系インターフェース: 各 HTTP ルート / ext メソッドの応答ペイロードの型
// - createIdle*Status 系: ACP 子プロセスが未起動のときに返す「空の」応答を作るヘルパー
// - mapDomainErrorToErrorKind: 例外を ServeErrorKind（構造化エラー分類）へ写像する
// 主な利用元: packages/cli/src/acp-integration/acpAgent.ts（子側で ext メソッドを実装）、
// packages/cli/src/serve/server.ts や routes/*（HTTP ルート）、packages/acp-bridge/src/bridgeClient.ts /
// session-control-plane.ts（デーモン側で ext メソッドを呼ぶ）、packages/sdk-typescript（型の再利用）。
// 型は「追加のみ（additive-only）」の互換方針で、古いデーモンには無いフィールドは省略可能（?）になっている。

import type { AvailableCommand } from '@agentclientprotocol/sdk';
import type { HookEventName } from '@qwen-code/qwen-code-core';
import { SkillError } from '@qwen-code/qwen-code-core';

// 【補足】すべての状態ペイロードの `v` フィールドに入るスキーマバージョン。`as const` により
// 型が number ではなくリテラル型 1 になり、`v: typeof STATUS_SCHEMA_VERSION` は「値 1 のみ許す」型になる。
export const STATUS_SCHEMA_VERSION = 1 as const;

// 【補足】ワークスペースのランタイム（ACP 子プロセス）における MCP・スキル等の各機能の準備状態。
// revision は状態が変わるたびに増える番号、runtimeEpoch は子プロセスの世代（再起動ごとに変わる）。
export interface ServeWorkspaceRuntimeCapabilityStatus {
  state: 'not_started' | 'starting' | 'ready' | 'stale' | 'error';
  revision: number;
  runtimeEpoch?: number;
  error?: { code: string; message: string };
}

// 【補足】ワークスペース単位のランタイム状態。state は cold（未起動）→ starting → active / idle →
// stopping と遷移する。runtimeLive は子プロセスが生きているか。
export interface ServeWorkspaceRuntimeStatus {
  v: typeof STATUS_SCHEMA_VERSION;
  workspaceCwd: string;
  state: 'cold' | 'starting' | 'active' | 'idle' | 'stopping';
  runtimeLive: boolean;
  runtimeEpoch: number;
  capabilities?: {
    mcp?: ServeWorkspaceRuntimeCapabilityStatus;
    skills?: ServeWorkspaceRuntimeCapabilityStatus;
  };
}

/**
 * Closed enumeration of structured error categories surfaced on diagnostic
 * status cells. Cells produced by `/workspace/preflight`, `/workspace/env`,
 * and (eventually) the MCP guardrails route share this taxonomy so SDK
 * consumers can branch on a known set rather than parsing free-form strings.
 *
 * 日本語
 * 診断用ステータスセルに表示される、構造化エラー分類の閉じた列挙。`/workspace/preflight`、
 * `/workspace/env`、そして（いずれ）MCP ガードレールのルートが生成するセルはこの分類を共有するので、
 * SDK 利用者は自由形式の文字列を解析するのではなく、既知の集合で分岐できる。
 * 【補足】`as const` 付き配列にして、下の `ServeErrorKind` 型（要素のユニオン型）を配列から導出している。
 * 実行時に値の一覧として使え、かつ型としても使える、TypeScript でよく使う enum 代替パターン。
 */
export const SERVE_ERROR_KINDS = [
  'missing_binary',
  'blocked_egress',
  'auth_env_error',
  'init_timeout',
  'restore_timeout',
  'protocol_error',
  'missing_file',
  'parse_error',
  'stat_failed',
  // Budget refusal under `--mcp-budget-mode=enforce`.
  // Surfaced on per-server `mcp_server` cells (refused at discovery)
  // and on the workspace-level `mcp_budget` cell (any refusal this pass).
  // `--mcp-budget-mode=enforce` 下での予算超過による拒否。サーバーごとの `mcp_server` セル
  // （探索時に拒否されたもの）と、ワークスペース全体の `mcp_budget` セル（今回の探索で 1 件でも
  // 拒否があった場合）に表示される。
  'budget_exhausted',
  // Runtime MCP mutation routes
  // 実行時の MCP 変更ルート用
  'mcp_budget_would_exceed',
  'mcp_server_spawn_failed',
  'invalid_config',
  // Prompt deadline + writer idle timeout
  // プロンプトの締め切り超過 と 書き込み側のアイドルタイムアウト
  'prompt_deadline_exceeded',
  'writer_idle_timeout',
] as const;

export type ServeErrorKind = (typeof SERVE_ERROR_KINDS)[number];

/**
 * Typed timeout raised by `withTimeout` in the bridge. Lets the diagnostic
 * mapping helper recognize init/heartbeat/extMethod timeouts via `instanceof`
 * instead of regex-matching message strings.
 *
 * 日本語
 * ブリッジの `withTimeout` が投げる型付きタイムアウト例外。診断の対応付けヘルパー
 * （mapDomainErrorToErrorKind）が、init/heartbeat/extMethod のタイムアウトをメッセージ文字列の
 * 正規表現照合ではなく `instanceof` で判別できるようにする。
 */
export class BridgeTimeoutError extends Error {
  readonly label: string;
  readonly timeoutMs: number;
  constructor(label: string, timeoutMs: number) {
    super(`AcpSessionBridge ${label} timed out after ${timeoutMs}ms`);
    this.name = 'BridgeTimeoutError';
    this.label = label;
    this.timeoutMs = timeoutMs;
  }
}

// 【補足】セッション復元（ACP の session/load または session/resume）のタイムアウト。
// BridgeTimeoutError のサブクラスなので、mapDomainErrorToErrorKind ではこちらを先に判定して
// 'restore_timeout' に分類する（親クラスの判定を先にすると 'init_timeout' になってしまう）。
export class SessionRestoreTimeoutError extends BridgeTimeoutError {
  readonly sessionId: string;
  readonly action: 'load' | 'resume';

  constructor(sessionId: string, action: 'load' | 'resume', timeoutMs: number) {
    super(`session/${action}`, timeoutMs);
    this.name = 'SessionRestoreTimeoutError';
    this.sessionId = sessionId;
    this.action = action;
  }
}

/**
 * Raised when the bridge observes its ACP child's transport closing while
 * a request is in flight (workspace status, session/* restore, or
 * mid-prompt). Replaces three `new Error('agent channel closed …')` sites
 * so `mapDomainErrorToErrorKind` can recognize the failure via
 * `instanceof` rather than regex-matching `.message`. The `context` suffix
 * preserves the legacy message wording so log greps and existing
 * diagnostic surfaces keep working.
 *
 * 日本語
 * リクエスト処理中（ワークスペース状態取得、session/* の復元、またはプロンプト実行中）に、ブリッジが
 * ACP 子プロセスの通信路が閉じたのを検知したときに投げる。`mapDomainErrorToErrorKind` が `.message` の
 * 正規表現照合ではなく `instanceof` で判別できるよう、3 箇所の `new Error('agent channel closed …')` を
 * 置き換えたもの。`context` の接尾辞は旧来のメッセージ文言を保つので、ログの grep や既存の診断表示は
 * そのまま動く。
 */
export class BridgeChannelClosedError extends Error {
  readonly context: string;
  constructor(context: string) {
    super(`agent channel closed ${context}`);
    this.name = 'BridgeChannelClosedError';
    this.context = context;
  }
}

/**
 * Raised by `defaultSpawnChannelFactory` when neither `QWEN_CLI_ENTRY` nor
 * `process.argv[1]` resolves to a path that can be re-spawned for the ACP
 * child. Replaces a generic `new Error(...)` so `mapDomainErrorToErrorKind`
 * can return `'missing_binary'` via `instanceof` rather than regex-matching
 * `.message`. The constructor message is preserved verbatim so existing
 * operator-facing diagnostics stay byte-for-byte compatible.
 *
 * 日本語
 * `QWEN_CLI_ENTRY` も `process.argv[1]` も、ACP 子プロセスとして再起動できるパスに解決できない場合に
 * `defaultSpawnChannelFactory` が投げる。汎用の `new Error(...)` を置き換えたもので、
 * `mapDomainErrorToErrorKind` が `.message` の正規表現照合ではなく `instanceof` で `'missing_binary'` を
 * 返せるようにする。コンストラクタのメッセージは一字一句そのまま保たれているので、運用者向けの既存診断は
 * バイト単位で互換のまま。
 * 【補足】実際の throw 箇所は spawnChannel.ts の createSpawnChannelFactory() が返すファクトリー内。
 */
export class MissingCliEntryError extends Error {
  constructor() {
    super(
      'Cannot determine CLI entry path for spawning the ACP child: ' +
        'process.argv[1] is empty and QWEN_CLI_ENTRY is unset. ' +
        'Set QWEN_CLI_ENTRY to the absolute path of the qwen entry ' +
        'script (e.g. `export QWEN_CLI_ENTRY=$(which qwen)`) to override.',
    );
    this.name = 'MissingCliEntryError';
  }
}

// 【補足】デーモン → ACP 子プロセスへ送る「読み取り専用」状態取得 ext メソッド名の一覧。
// ACP の拡張メソッド（extMethod）機能を使い、標準 ACP に無い独自 API を名前空間 `qwen/status/...` で定義している。
// 子側の実装は packages/cli/src/acp-integration/acpAgent.ts、呼び出し側は bridgeClient.ts など。
// `as const` により各値がリテラル型になり、タイプミスをコンパイル時に検出できる。
export const SERVE_STATUS_EXT_METHODS = {
  channelPing: 'qwen/status/channel/ping',
  workspaceMcp: 'qwen/status/workspace/mcp',
  workspaceMcpTools: 'qwen/status/workspace/mcp/tools',
  workspaceMcpResources: 'qwen/status/workspace/mcp/resources',
  workspaceSkills: 'qwen/status/workspace/skills',
  workspaceTools: 'qwen/status/workspace/tools',
  workspaceProviders: 'qwen/status/workspace/providers',
  workspaceMemory: 'qwen/status/workspace/memory',
  workspaceAgents: 'qwen/status/workspace/agents',
  workspacePreflight: 'qwen/status/workspace/preflight',
  sessionContext: 'qwen/status/session/context',
  sessionContextUsage: 'qwen/status/session/context_usage',
  sessionSupportedCommands: 'qwen/status/session/supported_commands',
  sessionTasks: 'qwen/status/session/tasks',
  sessionTaskRuntime: 'qwen/status/session/task_runtime',
  sessionAgents: 'qwen/status/session/agents',
  sessionAgentTrace: 'qwen/status/session/agent_trace',
  sessionStats: 'qwen/status/session/stats',
  sessionLspStatus: 'qwen/status/session/lsp',
  sessionResources: 'qwen/status/session/resources',
  /**
   * Read one saved workflow definition (script + parsed `meta`). Params:
   * `{ sessionId, name }`; result: `ServeSessionSavedWorkflowStatus`, whose
   * `workflow` is null when the name is unknown or Workflow controls are
   * unavailable.
   *
   * 日本語
   * 保存済みワークフロー定義を 1 件読む（スクリプト + 解析済みの `meta`）。パラメータ:
   * `{ sessionId, name }`、結果: `ServeSessionSavedWorkflowStatus`。名前が不明な場合や
   * Workflow の操作が利用できない場合、その `workflow` は null になる。
   */
  sessionSavedWorkflow: 'qwen/status/session/saved_workflow',
  sessionTranscript: 'qwen/status/session/transcript',
  sessionTurnIndex: 'qwen/status/session/turn_index',
  sessionMessageGroups: 'qwen/status/session/message_groups',
  sessionRewindSnapshots: 'qwen/status/session/rewind_snapshots',
  workspaceHooks: 'qwen/status/workspace/hooks',
  sessionHooks: 'qwen/status/session/hooks',
  workspaceExtensions: 'qwen/status/workspace/extensions',
  // Process-wide rss/cpu of this ACP child, self-reported to the daemon for
  // the Daemon Status resource charts (workspace-scoped; no sessionId).
  // この ACP 子プロセス全体の rss/cpu。Daemon Status のリソースグラフ用に子がデーモンへ自己申告する
  // （ワークスペース単位なので sessionId は無い）。
  workspaceResource: 'qwen/status/workspace/resource',
} as const;

/**
 * The client capability (`clientCapabilities._meta`) naming the Mod row
 * sites a client draws. The child then runs each session's Mods on the
 * `desktop` surface and answers `sessionModRow` for those sites.
 *
 * 日本語
 * クライアントが描画する Mod の行サイト（row site）を名指しするクライアント機能
 * （`clientCapabilities._meta` のキー）。これを受けた子プロセスは、各セッションの Mod を `desktop`
 * サーフェス上で実行し、それらのサイトについて `sessionModRow` に応答する。
 */
export const MOD_ROWS_CLIENT_CAPABILITY = 'qwen.modRows';

/** The Mod row sites the Web Shell draws, which the bridge declares. （Web Shell が描画し、ブリッジが宣言する Mod の行サイト） */
export const WEB_SHELL_MOD_ROW_SITES: readonly string[] = [
  'AssistantMessage',
  'Thinking',
];

/**
 * A session's answer for one row: no hook hears its site, so the client asks
 * no more of the session; its hooks did not answer in time or the session
 * moved on, so it may ask again; or their answer, with `props` to draw only
 * where they rewrote the row.
 *
 * 日本語
 * 1 行に対するセッションの回答:
 * - 'unhooked': そのサイトを聞くフックが無いので、クライアントはこのセッションにもう問い合わせない
 * - 'unanswered': フックが時間内に答えなかったか、セッションが先へ進んだので、再度問い合わせてよい
 * - 'answered': フックの回答。フックが行を書き換えた場合にのみ、描画用の `props` が付く
 * 【補足】status を判別子（discriminant）とするユニオン型で、TypeScript は status の値で型を絞り込める。
 */
export type BridgeModRowAnswer =
  | { status: 'unhooked' }
  | { status: 'unanswered' }
  | { status: 'answered'; props?: Record<string, unknown> };

/**
 * Control-plane (mutation) ACP extMethods introduced in Mutation control.
 * Distinct from `SERVE_STATUS_EXT_METHODS` so reviewers can grep mutation
 * surface independently from read-only diagnostics. Each route in
 * `server.ts` forwards through the matching extMethod into `acpAgent.ts`
 * which then mutates Config / ToolRegistry / McpClientManager state.
 *
 * 日本語
 * Mutation control で導入された、制御プレーン（状態変更）用の ACP extMethod。読み取り専用の診断と
 * 別に変更系の API 面を grep できるよう、`SERVE_STATUS_EXT_METHODS` とは分けてある。`server.ts` の各ルートは
 * 対応する extMethod を通じて `acpAgent.ts` へ転送され、そこで Config / ToolRegistry / McpClientManager の
 * 状態が変更される。
 * 【補足】大半は親（デーモン）→ 子（`qwen --acp`）方向の呼び出しだが、clientMcpMessage /
 * externalToolGuardPrepare / createSubSession など一部は子 → 親方向（各エントリのコメント参照）。
 */
export const SERVE_CONTROL_EXT_METHODS = {
  sessionClose: 'qwen/control/session/close',
  sessionApprovalMode: 'qwen/control/session/approval_mode',
  sessionBranch: 'qwen/control/session/branch',
  sessionSideTask: 'qwen/control/session/side_task',
  sessionForkAgent: 'qwen/control/session/fork_agent',
  sessionRecap: 'qwen/control/session/recap',
  /**
   * Ask a session's Mods for a transcript row the client draws. Params:
   * `{ sessionId, component, props }`; result: `BridgeModRowAnswer`.
   *
   * 日本語
   * クライアントが描画するトランスクリプトの行について、セッションの Mod に問い合わせる。
   * パラメータ: `{ sessionId, component, props }`、結果: `BridgeModRowAnswer`。
   */
  sessionModRow: 'qwen/control/session/mod_row',
  sessionGenerationStart: 'qwen/control/session/generation/start',
  sessionGenerationCancel: 'qwen/control/session/generation/cancel',
  sessionBtw: 'qwen/control/session/btw',
  sessionShellHistory: 'qwen/control/session/shell_history',
  sessionLanguage: 'qwen/control/session/language',
  sessionMessagesDelete: 'qwen/control/session/messages_delete',
  sessionRewind: 'qwen/control/session/rewind',
  sessionContinue: 'qwen/control/session/continue',
  sessionTitle: 'qwen/control/session/title',
  sessionParent: 'qwen/control/session/parent',
  sessionSource: 'qwen/control/session/source',
  sessionLiveConversation: 'qwen/control/session/live-conversation',
  sessionLiveTranscript: 'qwen/control/session/live-transcript',
  sessionBackgroundNotification: 'qwen/control/session/background_notification',
  /**
   * Session multi-agent: write an `agent_mention` / `agent_message` record
   * into the chat session (durable record + main-model history, no turn).
   * Params/result: `SessionExternalRecordRequest` / `SessionExternalRecordResponse`
   * (core `agents/session-agents/contract.ts`).
   *
   * 日本語
   * セッションのマルチエージェント機能: `agent_mention` / `agent_message` レコードをチャットセッションに
   * 書き込む（永続レコード + メインモデルの履歴に追加。ターンは開始しない）。
   * パラメータ/結果: `SessionExternalRecordRequest` / `SessionExternalRecordResponse`
   * （core の `agents/session-agents/contract.ts`）。
   */
  sessionExternalRecord: 'qwen/control/session/external_record',
  sessionArtifactsPersist: 'qwen/control/session/artifacts/persist',
  workspaceMcpRestart: 'qwen/control/workspace/mcp/restart',
  workspaceMcpManage: 'qwen/control/workspace/mcp/manage',
  workspaceMcpInitialize: 'qwen/control/workspace/mcp/initialize',
  workspaceMcpReload: 'qwen/control/workspace/mcp/reload',
  /**
   * Record the user's decision on the workspace's pending project hooks.
   * A dedicated control route, not session/request_permission: permission
   * prompts are auto-answered by automation clients, while this decision
   * persists a hash-bound approval and must be an explicit user act.
   * Params: `{ decision: 'approve' | 'reject' }`; result:
   * `{ decision, reloaded }`.
   *
   * 日本語
   * ワークスペースの保留中プロジェクトフックに対するユーザーの決定を記録する。session/request_permission
   * ではなく専用の制御ルートにしている理由: 権限プロンプトは自動化クライアントが自動応答してしまうが、
   * この決定はハッシュに紐づいた承認を永続化するので、ユーザーの明示的な操作でなければならない。
   * パラメータ: `{ decision: 'approve' | 'reject' }`、結果: `{ decision, reloaded }`。
   */
  projectHooksApprove: 'qwen/control/workspace/hooks/approve',
  workspaceAgentGenerate: 'qwen/control/workspace/agents/generate',
  workspaceGenerationStart: 'qwen/control/workspace/generation/start',
  workspaceGenerationCancel: 'qwen/control/workspace/generation/cancel',
  workspaceSessionWorkflow: 'qwen/control/workspace/session-workflow',
  /**
   * Add or remove one extra directory in the workspace context. Applies to
   * every live session of the runtime and persists the resulting list to the
   * workspace setting `context.includeDirectories`. Params:
   * `{ action: 'add' | 'remove', path }`; result:
   * `{ primaryDirectory, directories, changed, warnings }`.
   *
   * 日本語
   * ワークスペースのコンテキストに追加ディレクトリを 1 つ追加または削除する。ランタイム上のすべての
   * 稼働中セッションに適用され、結果の一覧をワークスペース設定 `context.includeDirectories` に永続化する。
   * パラメータ: `{ action: 'add' | 'remove', path }`、
   * 結果: `{ primaryDirectory, directories, changed, warnings }`。
   */
  workspaceDirectories: 'qwen/control/workspace/directories',
  workspaceMemoryRememberAvailability:
    'qwen/control/workspace/memory/remember/availability',
  workspaceMemoryRemember: 'qwen/control/workspace/memory/remember',
  workspaceMemoryImportPlan: 'qwen/control/workspace/memory/import/plan',
  workspaceMemoryForget: 'qwen/control/workspace/memory/forget',
  workspaceMemoryDream: 'qwen/control/workspace/memory/dream',
  /**
   * Sessionless user-level language sync: the runtime switches its process
   * UI language, reloads the user-scope settings the daemon already
   * persisted, and, when `syncOutputLanguage` is true, refreshes every local
   * session's system instruction.
   * Params: `{ language, syncOutputLanguage }`; result:
   * `{ language, sessions, failed }`.
   *
   * 日本語
   * セッションに依存しないユーザーレベルの言語同期: ランタイムはプロセスの UI 言語を切り替え、デーモンが
   * 既に永続化したユーザースコープ設定を再読み込みし、`syncOutputLanguage` が true なら全ローカル
   * セッションのシステム指示（system instruction）を更新する。
   * パラメータ: `{ language, syncOutputLanguage }`、結果: `{ language, sessions, failed }`。
   */
  userLanguage: 'qwen/control/user/language',
  // Runtime MCP server mutation ext-methods
  // 実行時の MCP サーバー変更用 ext メソッド
  // 【注意: 実装との差異】直後の sessionTaskCancel 等はタスク制御であり、MCP の runtime-add/remove は
  // もっと下（sessionMcpRuntimeAdd 以降）にある。見出しコメントの位置が実際の並びとずれている。
  sessionTaskCancel: 'qwen/control/session/task/cancel',
  /**
   * Control a workflow run, delete its history, or start a new run from a
   * saved definition or a caller-supplied script. Params:
   * `{ sessionId, taskId, action }` plus the optional start input
   * ({@link ServeWorkflowActionInput}) the two start actions read.
   *
   * 日本語
   * ワークフロー実行を制御する、その履歴を削除する、または保存済み定義や呼び出し側が渡したスクリプトから
   * 新しい実行を開始する。パラメータ: `{ sessionId, taskId, action }` に加え、2 つの開始アクションが読む
   * 任意の開始入力（{@link ServeWorkflowActionInput}）。
   */
  sessionWorkflowTaskAction: 'qwen/control/session/task/workflow-action',
  sessionGoalControl: 'qwen/control/session/goal/control',
  sessionGoalClear: 'qwen/control/session/goal/clear',
  /**
   * Read a live session's `/goal` state from the child's Goal runtime. Params:
   * `{ sessionId }`; result: `BridgeSessionGoal` — the runtime's
   * `GoalSnapshotV2` plus `active`, a projection of it for clients that still
   * read the older shape.
   *
   * 日本語
   * 稼働中セッションの `/goal` 状態を子プロセスの Goal ランタイムから読む。パラメータ: `{ sessionId }`、
   * 結果: `BridgeSessionGoal` — ランタイムの `GoalSnapshotV2` に、旧形式を読むクライアント向けの
   * 射影である `active` を加えたもの。
   */
  sessionGoalGet: 'qwen/control/session/goal/get',
  sessionMcpRuntimeAdd: 'qwen/control/session/mcp/runtime-add',
  sessionMcpRuntimeRemove: 'qwen/control/session/mcp/runtime-remove',
  /** Read a bounded settled `turn_result` from the active transcript. （稼働中トランスクリプトから、サイズ上限付きの確定済み `turn_result` を読む） */
  sessionTurnStatus: 'qwen/control/session/turn_status',
  /**
   * Record a per-turn satisfied/not-satisfied mark into the session's
   * telemetry pipeline. Params: `{ sessionId, promptId, rating: 'up' |
   * 'down' }`; result: `{ recorded }` — false when the session workspace's
   * `ui.enableUserFeedback` setting suppresses collection. The child maps
   * the rating onto `UserFeedbackRating` and calls `logUserFeedback` with
   * its own session Config.
   *
   * 日本語
   * ターンごとの満足/不満足の評価をセッションのテレメトリパイプラインに記録する。
   * パラメータ: `{ sessionId, promptId, rating: 'up' | 'down' }`、結果: `{ recorded }` — セッションの
   * ワークスペース設定 `ui.enableUserFeedback` が収集を抑止している場合は false。子プロセスは rating を
   * `UserFeedbackRating` に対応付け、自身のセッション Config で `logUserFeedback` を呼ぶ。
   */
  sessionFeedback: 'qwen/control/session/feedback',
  workspaceMcpRuntimeAdd: 'qwen/control/workspace/mcp/runtime-add',
  workspaceMcpRuntimeRemove: 'qwen/control/workspace/mcp/runtime-remove',
  workspaceModelProvidersReload:
    'qwen/control/workspace/model-providers/reload',
  workspaceReload: 'qwen/control/workspace/reload',
  workspaceSkillsRefresh: 'qwen/control/workspace/skills/refresh',
  workspaceExtensionsRefresh: 'qwen/control/workspace/extensions/refresh',
  /**
   * A paired Bridge sends a session-affecting workspace change, already
   * persisted by the workspace-control engine or the daemon, to every other
   * live engine. Params: `{ v: 1, revision, kind, tightening, cwd }` plus
   * `enabled` for `sessionWorkflow` and `reason` for `skills`. The engine
   * re-reads that setting, applies it to every live session before the
   * session's next prompt, model request or tool dispatch, cancels a turn it
   * cannot revalidate, and only then answers `{ v: 1, revision,
   * acknowledged: true }`. Any other answer is not an acknowledgement.
   *
   * 日本語
   * ペアになった Bridge が、workspace-control エンジンまたはデーモンが既に永続化した「セッションに影響する
   * ワークスペース変更」を、他のすべての稼働中エンジンへ送る。パラメータ: `{ v: 1, revision, kind, tightening, cwd }`
   * に加え、`sessionWorkflow` なら `enabled`、`skills` なら `reason`。エンジンはその設定を読み直し、
   * 各稼働中セッションの次のプロンプト・モデルリクエスト・ツール実行の前に適用し、再検証できないターンは
   * キャンセルし、その後で初めて `{ v: 1, revision, acknowledged: true }` と応答する。
   * それ以外の応答は確認応答（acknowledgement）とはみなされない。
   */
  workspaceChange: 'qwen/control/workspace/change',
  /**
   * Reverse tool channel (issue #5626, Phase 2). Unlike every other entry
   * here — which the PARENT serve process calls DOWN into the `qwen --acp`
   * child — this one is called by the CHILD UP into the parent: a
   * client-hosted (extension) MCP server's `sendSdkMcpMessage` round-trips a
   * JSON-RPC `mcp_message` from the child's `McpClientManager` back to the
   * parent's `ClientMcpRegistrar`, which pushes it down the daemon WS to the
   * client and returns the correlated response. Params: `{ server, payload }`;
   * result: `{ payload }`.
   *
   * 日本語
   * 逆方向のツールチャネル（issue #5626, Phase 2）。ここにある他のエントリ — 親の serve プロセスが
   * `qwen --acp` 子へ「下向き」に呼ぶもの — と違い、これは子から親へ「上向き」に呼ばれる: クライアント側で
   * ホストされる（拡張機能の）MCP サーバーの `sendSdkMcpMessage` が、子の `McpClientManager` から JSON-RPC の
   * `mcp_message` を親の `ClientMcpRegistrar` へ往復させ、親はそれをデーモンの WebSocket 経由でクライアントへ
   * 送り、対応する応答を返す。パラメータ: `{ server, payload }`、結果: `{ payload }`。
   */
  clientMcpMessage: 'qwen/control/client_mcp/message',
  /**
   * Called by a private ACP CHILD immediately before a tool executor. The
   * parent validates the runtime-owned session/prompt identity, invokes its
   * configured external provider once, and returns allow/deny. Unavailable
   * unless the daemon explicitly enabled required external guarding.
   *
   * 日本語
   * 非公開の ACP 子プロセスが、ツール実行の直前に呼ぶ。親はランタイムが所有するセッション/プロンプトの
   * 同一性を検証し、設定済みの外部プロバイダーを 1 回呼び出し、許可/拒否を返す。デーモンが必須の外部
   * ガードを明示的に有効化していない限り利用できない。
   * 【補足】関連実装: packages/acp-bridge/src/externalToolGuard.ts。
   */
  externalToolGuardPrepare: 'qwen/control/external_tool_guard/prepare',
  sessionCd: 'qwen/control/session/cd',
  sessionManagedConversationBindingCommit:
    'qwen/control/session/managed-conversation-binding/commit',
  sessionManagedConversationBindingRelease:
    'qwen/control/session/managed-conversation-binding/release',
  resolveSubSessionWorkspace: 'qwen/control/resolve-sub-session-workspace',
  /**
   * Also called by the CHILD UP into the parent (like `clientMcpMessage`): the
   * `create_sub_session` tool, running inside a child's agent turn, asks the
   * daemon to spawn a fresh top-level sub-session and run a prompt in it. Params:
   * `{ prompt, completion:'sent'|'first-turn', model?, name?, callerSessionId? }`;
   * result: `{ sessionId, result?, stopReason? }` (result present only for the
   * `first-turn` mode, which waits for the sub-session's first turn to finish).
   *
   * 日本語
   * これも子から親へ「上向き」に呼ばれる（`clientMcpMessage` と同様）: 子のエージェントターン内で動く
   * `create_sub_session` ツールが、デーモンに新しいトップレベルのサブセッションを起動させ、その中で
   * プロンプトを実行させる。パラメータ: `{ prompt, completion:'sent'|'first-turn', model?, name?, callerSessionId? }`、
   * 結果: `{ sessionId, result?, stopReason? }`（result はサブセッションの最初のターン完了を待つ
   * `first-turn` モードのときだけ付く）。
   */
  createSubSession: 'qwen/control/create-sub-session',
  createCurrentSessionScheduledTask:
    'qwen/control/scheduled-task/create-current',
  liveCaptureScreenContext: 'qwen/control/live/capture-screen-context',
  liveTaskTool: 'qwen/control/live/task-tool',
  liveSpeakToUser: 'qwen/control/live/speak-to-user',
  channelDelivery: 'qwen/control/channel-delivery',
} as const;

// 【補足】診断セル共通の状態値。ServeStatusCell は各種診断（MCP サーバー、スキル、プロバイダー、
// 環境、プリフライト等）の 1 項目を表す共通の形で、kind で種類、status で状態、errorKind で
// 構造化されたエラー分類、hint で対処のヒントを伝える。各 Serve*Status はこれを extends して拡張する。
export type ServeStatus =
  | 'ok'
  | 'warning'
  | 'error'
  | 'disabled'
  | 'not_started'
  | 'unknown';

export interface ServeStatusCell {
  kind: string;
  status: ServeStatus;
  error?: string;
  errorKind?: ServeErrorKind;
  hint?: string;
}

export type ServeMcpDiscoveryState =
  | 'not_started'
  | 'in_progress'
  | 'completed';

export type ServeMcpServerRuntimeStatus =
  | 'connected'
  | 'connecting'
  | 'disconnected';

export type ServeMcpTransport =
  | 'stdio'
  | 'sse'
  | 'http'
  | 'websocket'
  | 'sdk'
  | 'unknown';

// 【補足】MCP（Model Context Protocol）サーバー 1 台分の診断セル（GET /workspace/mcp の servers[] 要素）。
// mcpStatus は接続状態、transport は通信方式（stdio=子プロセス、sse/http/websocket=ネットワーク、
// sdk=クライアント側ホスト）、source/configOrigin はどの設定から来たか、approvalState は
// プロジェクト由来サーバーの利用承認状態、hasOAuthTokens/requiresAuth/authentication* は OAuth 認証状態。
export interface ServeWorkspaceMcpServerStatus extends ServeStatusCell {
  kind: 'mcp_server';
  name: string;
  mcpStatus?: ServeMcpServerRuntimeStatus;
  transport: ServeMcpTransport;
  disabled: boolean;
  hasOAuthTokens?: boolean;
  requiresAuth?: boolean;
  approvalState?: 'pending' | 'rejected';
  authenticationState?: 'pending' | 'succeeded' | 'failed';
  authenticationError?: string;
  source?: 'user' | 'project' | 'extension';
  configOrigin?:
    | 'user_settings'
    | 'workspace_settings'
    | 'project_mcp_json'
    | 'system_settings'
    | 'extension'
    | 'runtime';
  removable?: boolean;
  config?: {
    command?: string;
    args?: string[];
    httpUrl?: string;
    url?: string;
    cwd?: string;
  };
  description?: string;
  extensionName?: string;
  /**
   * Count of MCP resources (`resources/list`) this server advertises,
   * from the workspace `ResourceRegistry`. Rides the existing status
   * payload so dashboards can show a "Resources: N" line and gate a
   * resource-browser affordance without a separate fetch. Absent on
   * older daemons; present (including `0`) on newer daemons for
   * non-disabled servers. The full list is fetched lazily via
   * `qwen/status/workspace/mcp/resources`.
   *
   * 日本語
   * このサーバーが公開する MCP リソース（`resources/list`）の件数。ワークスペースの `ResourceRegistry` から
   * 取る。既存の状態ペイロードに相乗りさせることで、ダッシュボードは別途取得せずに「Resources: N」行を表示し、
   * リソースブラウザーの操作可否を決められる。古いデーモンでは省略、新しいデーモンでは無効化されていない
   * サーバーについて（`0` を含め）必ず付く。完全な一覧は `qwen/status/workspace/mcp/resources` で遅延取得する。
   */
  resourceCount?: number;
  /**
   * Count of MCP prompts (`prompts/list`) this server advertises, from
   * the workspace `PromptRegistry`. Inline-only (there is no prompt
   * drill-down endpoint — prompts surface as slash commands), so this
   * count is the sole signal a dashboard has. Absent on older daemons;
   * present (including `0`) on newer daemons for non-disabled servers.
   *
   * 日本語
   * このサーバーが公開する MCP プロンプト（`prompts/list`）の件数。ワークスペースの `PromptRegistry` から取る。
   * インラインのみ（プロンプトはスラッシュコマンドとして表に出るので、詳細取得のエンドポイントは無い）なので、
   * ダッシュボードにとってはこの件数が唯一の手がかり。古いデーモンでは省略、新しいデーモンでは無効化されて
   * いないサーバーについて（`0` を含め）必ず付く。
   */
  promptCount?: number;
  /**
   * Why this server is not live, when known. Distinguishes
   * operator-disabled (`disabled: true` from `disabledMcpServers`
   * config) from The budget feature budget-refused (`status: 'error', errorKind:
   * 'budget_exhausted'`). Operators dashboarding the workspace
   * shouldn't have to cross-reference the `errors[]` or `budgets[]`
   * arrays to render a per-server row correctly.
   *
   * 日本語
   * 分かっている場合の、このサーバーが稼働していない理由。運用者による無効化（`disabledMcpServers` 設定由来の
   * `disabled: true`）と、予算機能による拒否（`status: 'error', errorKind: 'budget_exhausted'`）を区別する。
   * ワークスペースをダッシュボード化する運用者が、サーバーごとの行を正しく描画するために `errors[]` や
   * `budgets[]` 配列を突き合わせなくて済むようにする。
   */
  disabledReason?: 'config' | 'budget';
  /**
   * Pool-mode workspaces can hold multiple
   * `PoolEntry` instances under the same `name` when sessions inject
   * different fingerprints (e.g. per-session OAuth headers). Absent on
   * older daemons and on daemons with `QWEN_SERVE_NO_MCP_POOL=1`;
   * present (≥1) when the pool advertises `mcp_workspace_pool`.
   * Operators use this to render an "N entries" badge or drill into
   * `entrySummary` for the per-entry breakdown.
   *
   * 日本語
   * プールモードのワークスペースでは、セッションが異なるフィンガープリント（例: セッションごとの OAuth ヘッダー）を
   * 注入すると、同じ `name` の下に複数の `PoolEntry` インスタンスを持つことがある。古いデーモンや
   * `QWEN_SERVE_NO_MCP_POOL=1` のデーモンでは省略され、プールが `mcp_workspace_pool` を広告している場合は
   * （1 以上で）付く。運用者はこれを使って「N entries」バッジを描画したり、エントリごとの内訳を `entrySummary` で
   * 掘り下げたりする。
   */
  entryCount?: number;
  /**
   * Per-entry breakdown for multi-entry server
   * names. `entryIndex` is a stable opaque integer assigned at entry
   * creation (V21-7) — NOT the raw fingerprint, which would leak
   * OAuth/env rotation timing through snapshot diffs. `refs` is the
   * count of sessions currently attached. `status` is the per-entry
   * runtime status (`connected` / `connecting` / `disconnected`) so
   * dashboards can show per-entry health when the aggregated
   * `mcpStatus` rolls up to `connected` while one entry is still
   * reconnecting.
   *
   * Old SDK clients ignore the field per the additive-only protocol
   * contract; new clients gate UI on `entryCount > 1`. The pair
   * (`entryCount`, `entrySummary`) is always present together when
   * advertised — `mcp_workspace_pool` capability tag implies both.
   *
   * 日本語
   * 複数エントリを持つサーバー名についての、エントリごとの内訳。`entryIndex` はエントリ作成時に割り当てられる
   * 安定した不透明な整数（V21-7）であり、生のフィンガープリントではない（それだとスナップショットの差分から
   * OAuth/環境変数のローテーション時期が漏れてしまう）。`refs` は現在接続しているセッション数。`status` は
   * エントリごとの実行時状態（`connected` / `connecting` / `disconnected`）で、集約された `mcpStatus` が
   * `connected` にまとまっていても 1 エントリがまだ再接続中、といった状態をダッシュボードで示せる。
   *
   * 追加のみ（additive-only）のプロトコル契約に従い、古い SDK クライアントはこのフィールドを無視する。新しい
   * クライアントは `entryCount > 1` で UI を出し分ける。広告される場合（`entryCount`, `entrySummary`）は常に
   * 対で存在する — `mcp_workspace_pool` 機能タグは両方の存在を意味する。
   */
  entrySummary?: ReadonlyArray<{
    entryIndex: number;
    refs: number;
    status: ServeMcpServerRuntimeStatus;
  }>;
}

/** Budget mode for the MCP client guardrails. （MCP クライアントのガードレールにおける予算モード。enforce=超過分を拒否、warn=警告のみ、off=無効） */
export type ServeMcpBudgetMode = 'enforce' | 'warn' | 'off';

/**
 * MCP budget status cell. Surfaced as one entry in
 * `ServeWorkspaceMcpStatus.budgets[]`. Daemons advertising
 * `mcp_workspace_pool` emit workspace-scoped accounting; the legacy no-pool
 * fallback emits session-scoped accounting.
 *
 * Consumers MUST tolerate additional entries with unrecognized
 * `scope` values — drop them rather than failing.
 *
 * 日本語
 * MCP 予算のステータスセル。`ServeWorkspaceMcpStatus.budgets[]` の 1 要素として表に出る。
 * `mcp_workspace_pool` を広告するデーモンはワークスペース単位の集計を出し、旧来のプール無しフォールバックは
 * セッション単位の集計を出す。
 *
 * 利用者は、認識できない `scope` 値を持つ追加エントリを許容しなければならない — 失敗せずに捨てること。
 */
export interface ServeMcpBudgetStatusCell extends ServeStatusCell {
  kind: 'mcp_budget';
  /**
   * Identifies which accounting scope this cell describes.
   *
   * `'workspace'` means sessions inside the selected runtime share an MCP pool
   * and budget. `'session'` is the legacy per-session manager used when
   * `mcp_workspace_pool` is absent.
   *
   * The `string & {}` widening keeps IDE autocomplete + literal narrowing for
   * known scopes while allowing unknown scopes through without a compile-time
   * break. Consumers drop unrecognized scopes rather than failing.
   *
   * 日本語
   * このセルがどの集計スコープを表すかを示す。
   *
   * `'workspace'` は、選択されたランタイム内のセッションが MCP プールと予算を共有することを意味する。
   * `'session'` は、`mcp_workspace_pool` が無い場合に使われる旧来のセッションごとのマネージャー。
   *
   * `string & {}` による型の拡張は、既知のスコープについて IDE の補完とリテラル型の絞り込みを保ちつつ、
   * 未知のスコープもコンパイルエラーにせず通すためのもの。利用者は認識できないスコープを失敗させずに捨てる。
   * 【補足】単に `| string` と書くと既知リテラルが string に吸収されて補完が効かなくなるため、
   * `string & {}` という TypeScript の定番テクニックを使っている。
   */
  scope: 'session' | 'workspace' | (string & {});
  /** Live (CONNECTED) MCP client count at snapshot time. （スナップショット時点で稼働中（CONNECTED）の MCP クライアント数） */
  liveCount: number;
  /** Configured cap (positive integer). Absent only when mode is `off`. （設定された上限（正の整数）。mode が `off` のときだけ省略される） */
  budget?: number;
  /** Active enforcement mode. `off` mode produces no cell — `budgets: []`. （有効な強制モード。`off` モードではセル自体が生成されない — `budgets: []`） */
  mode: ServeMcpBudgetMode;
  /** Servers refused during the most recent discovery pass. （直近の探索パスで拒否されたサーバー数） */
  refusedCount: number;
}

// 【補足】GET /workspace/mcp（ext メソッド qwen/status/workspace/mcp）の応答全体。
// initialized は ACP 子が MCP 初期化済みか、source は稼働中の子から取ったか（live）キャッシュか（cache）。
// 子が未起動のときは createIdleWorkspaceMcpStatus() の空応答が使われる。
export interface ServeWorkspaceMcpStatus {
  v: typeof STATUS_SCHEMA_VERSION;
  workspaceCwd: string;
  initialized: boolean;
  runtimeEpoch?: number;
  source?: 'live' | 'cache';
  discoveryState?: ServeMcpDiscoveryState;
  servers: ServeWorkspaceMcpServerStatus[];
  errors?: ServeStatusCell[];
  /** The budget feature: live MCP client count (sum across all transports). （予算機能: 稼働中の MCP クライアント数（全トランスポートの合計）） */
  clientCount?: number;
  /** The budget feature: configured budget. Absent when no cap was set. （予算機能: 設定された予算。上限未設定なら省略） */
  clientBudget?: number;
  /** The budget feature: active enforcement mode. Absent on older daemons. （予算機能: 有効な強制モード。古いデーモンでは省略） */
  budgetMode?: ServeMcpBudgetMode;
  /**
   * The budget feature: workspace-level status cells for budget enforcement. Always
   * an array (possibly empty) on newer daemons; absent on older
   * daemons. A future version may add a `scope: 'pool'` cell alongside.
   *
   * 日本語
   * 予算機能: 予算強制のためのワークスペースレベルのステータスセル。新しいデーモンでは常に配列（空の場合あり）、
   * 古いデーモンでは省略。将来のバージョンでは `scope: 'pool'` のセルが並んで追加されるかもしれない。
   */
  budgets?: ServeMcpBudgetStatusCell[];
}

// 【補足】MCP サーバーが提供するツール 1 件（GET /workspace/mcp/:server/tools の要素）。
// serverToolName はサーバー側の元のツール名（name はモデルに見せる修飾済みの名前）、
// isValid/invalidReason は名前・説明などの必須項目が揃っているか（acpAgent.ts で name / description の
// 欠落などを検査して理由をカンマ区切りで入れる）。
export interface ServeWorkspaceMcpToolStatus {
  name: string;
  serverToolName?: string;
  description?: string;
  schema?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
  isValid: boolean;
  invalidReason?: string;
}

export interface ServeWorkspaceMcpToolsStatus {
  v: typeof STATUS_SCHEMA_VERSION;
  workspaceCwd: string;
  serverName: string;
  initialized: boolean;
  runtimeEpoch?: number;
  acpChannelLive: boolean;
  tools: ServeWorkspaceMcpToolStatus[];
  errors?: ServeStatusCell[];
}

/**
 * One resource advertised by an MCP server (`resources/list`). Mirrors
 * the `MCPResourceDisplayInfo` the TUI `/mcp` dialog renders: metadata
 * only (no content). The content is read on demand in-chat via the
 * `@<serverName>:<uri>` reference, which the frontend reconstructs from
 * `serverName` (the parent `ServeWorkspaceMcpResourcesStatus`) + `uri`.
 *
 * 日本語
 * MCP サーバーが公開するリソース 1 件（`resources/list`）。TUI の `/mcp` ダイアログが描画する
 * `MCPResourceDisplayInfo` と同じく、メタデータのみ（内容は含まない）。内容はチャット中に
 * `@<serverName>:<uri>` 参照でオンデマンドに読まれ、フロントエンドはそれを `serverName`
 * （親の `ServeWorkspaceMcpResourcesStatus`）+ `uri` から組み立てる。
 */
export interface ServeWorkspaceMcpResourceStatus {
  uri: string;
  name?: string;
  title?: string;
  description?: string;
  mimeType?: string;
  size?: number;
}

/**
 * Drill-down payload for `GET /workspace/mcp/:server/resources`. Mirrors
 * `ServeWorkspaceMcpToolsStatus` — resources are a per-server drill-down
 * exactly like tools, kept off the base `/workspace/mcp` status so that
 * frequently-polled payload stays lean.
 *
 * 日本語
 * `GET /workspace/mcp/:server/resources` の詳細ペイロード。`ServeWorkspaceMcpToolsStatus` と同じ形 —
 * リソースはツールとまったく同じくサーバーごとの詳細取得であり、頻繁にポーリングされる基本の
 * `/workspace/mcp` 状態を軽量に保つため、そちらには含めない。
 */
export interface ServeWorkspaceMcpResourcesStatus {
  v: typeof STATUS_SCHEMA_VERSION;
  workspaceCwd: string;
  serverName: string;
  initialized: boolean;
  runtimeEpoch?: number;
  acpChannelLive: boolean;
  resources: ServeWorkspaceMcpResourceStatus[];
  errors?: ServeStatusCell[];
}

// 【補足】スキルの所在レベル: project（.qwen/skills）、user（~/.qwen/skills）、extension（拡張機能同梱）、
// bundled（CLI 同梱）。
export type ServeSkillLevel = 'project' | 'user' | 'extension' | 'bundled';

// 【補足】スキル 1 件の診断セル。modelInvocable はモデルが自動で呼べるか、disabledReason は無効理由
// （hard=設定で明示無効、default=既定で無効、inactive_extension=提供元の拡張が非アクティブ）、
// lockedScope はどの設定階層で固定されているか、userInvocable が false ならユーザーのスラッシュ呼び出し不可。
export interface ServeWorkspaceSkillStatus extends ServeStatusCell {
  kind: 'skill';
  name: string;
  description: string;
  level: ServeSkillLevel;
  modelInvocable: boolean;
  disabledReason?: 'hard' | 'default' | 'inactive_extension';
  lockedScope?: 'system' | 'user' | 'systemDefaults';
  userInvocable?: false;
  installedPath?: string;
  argumentHint?: string;
  model?: string;
  /** Canonical name of the extension that provides this skill. （このスキルを提供する拡張機能の正規名） */
  extensionName?: string;
  /** Localized presentation name; never use as an extension identity. （ローカライズされた表示名。拡張機能の識別子としては決して使わないこと） */
  extensionDisplayName?: string;
}

// 【補足】スキル再読み込み（qwen/control/workspace/skills/refresh）の結果。成功/失敗したセッション数・
// Config 数と、再読み込みの理由（settings=設定変更、content=スキルファイル内容の変更、all=両方）。
export interface ServeWorkspaceSkillsRefreshResult {
  sessionsRefreshed: number;
  sessionsFailed: number;
  configsRefreshed?: number;
  configsFailed?: number;
  reason?: ServeWorkspaceSkillsRefreshReason;
}

export type ServeWorkspaceSkillsRefreshReason = 'settings' | 'content' | 'all';

export interface ServeWorkspaceSkillsStatus {
  v: typeof STATUS_SCHEMA_VERSION;
  workspaceCwd: string;
  initialized: boolean;
  runtimeEpoch?: number;
  skills: ServeWorkspaceSkillStatus[];
  errors?: ServeStatusCell[];
  /** Daemon observation metadata; omitted by direct runtime/config reads. （デーモンによる観測メタデータ。ランタイム/設定を直接読む場合は省略される） */
  // 【補足】observedAt=観測時刻、ageMs=経過時間、stale=古いとみなすか、refreshing=再取得中か。
  snapshot?: {
    observedAt: number;
    ageMs: number;
    stale: boolean;
    refreshing: boolean;
  };
}

/**
 * Sanitized Skill and MCP snapshots built from one live session's Config.
 * The nested workspace status envelopes are reused intentionally so their
 * loading, error, discovery, and compatibility fields remain identical.
 *
 * 日本語
 * 1 つの稼働中セッションの Config から作った、サニタイズ済みのスキルと MCP のスナップショット。
 * 入れ子のワークスペース状態エンベロープを意図的に再利用しているので、読み込み・エラー・探索・互換性の
 * 各フィールドは同一のまま保たれる。
 */
export interface ServeSessionResourcesStatus {
  v: typeof STATUS_SCHEMA_VERSION;
  sessionId: string;
  workspaceCwd: string;
  skills: ServeWorkspaceSkillsStatus;
  /**
   * Session-scoped MCP snapshot. Status, discovery, and accounting come from
   * the selected session's manager; workspace-owned pool, budget, and
   * discovery-error enrichments are absent. The name-keyed `hasOAuthTokens`,
   * `requiresAuth`, `authenticationState`, and `authenticationError` fields
   * are always absent; consumers must not treat their absence as a negative
   * authentication state.
   *
   * 日本語
   * セッション単位の MCP スナップショット。状態・探索・集計は選択されたセッションのマネージャーから取り、
   * ワークスペースが所有するプール・予算・探索エラーの補強情報は含まれない。名前をキーとする
   * `hasOAuthTokens`、`requiresAuth`、`authenticationState`、`authenticationError` の各フィールドは常に
   * 省略される。利用者はそれらが無いことを「未認証」という否定的な認証状態として扱ってはならない。
   */
  mcp: ServeWorkspaceMcpStatus;
}

// 【補足】以下はモデルプロバイダー診断（GET /workspace/providers）の型。
// ServeWorkspaceProviderCurrent: 現在選択中の認証方式・モデル ID・ベース URL、および補助用の
// 高速モデル（fastModelId）・画像対応モデル（visionModelId）。
export interface ServeWorkspaceProviderCurrent {
  authType?: string;
  modelId?: string;
  baseUrl?: string;
  fastModelId?: string;
  visionModelId?: string;
}

// 【補足】選択可能なモデル 1 件。contextLimit はコンテキストウィンドウのトークン上限、modalities は
// 画像/PDF/音声/動画の入力対応、envKey は API キーを読む環境変数名（値そのものは含まない）、
// isRuntime は設定ファイルではなく実行時に追加されたモデルかどうか。
export interface ServeWorkspaceProviderModel {
  configurationKey?: string;
  modelId: string;
  baseModelId: string;
  name: string;
  description?: string | null;
  contextLimit?: number;
  modalities?: {
    image?: boolean;
    pdf?: boolean;
    audio?: boolean;
    video?: boolean;
  };
  baseUrl?: string;
  envKey?: string;
  isCurrent: boolean;
  isRuntime: boolean;
  configOptions?: unknown[];
}

export interface ServeWorkspaceProviderStatus extends ServeStatusCell {
  kind: 'model_provider';
  authType: string;
  current: boolean;
  models: ServeWorkspaceProviderModel[];
}

export interface ServeWorkspaceProvidersStatus {
  v: typeof STATUS_SCHEMA_VERSION;
  workspaceCwd: string;
  initialized: boolean;
  acpChannelLive?: boolean;
  current?: ServeWorkspaceProviderCurrent;
  approvalMode?: string;
  providers: ServeWorkspaceProviderStatus[];
  errors?: ServeStatusCell[];
}

// 【補足】セッションのコンテキスト状態（qwen/status/session/context）。recovery はセッション復元時の状況
// （clean=正常、interrupted_prompt/turn=プロンプトやターンの途中で中断、degraded_history=履歴が一部劣化）と
// 続行可否。state は ACP のモデル/モード/設定オプション等をそのまま運ぶ汎用入れ物
// （`[key: string]: unknown` はインデックスシグネチャで、任意のキーを許す）。
export interface ServeSessionContextStatus {
  v: typeof STATUS_SCHEMA_VERSION;
  sessionId: string;
  workspaceCwd: string;
  /** Whether the session can durably accept a daemon completion notification. （このセッションが、デーモンからの完了通知を永続的に受け入れられるか） */
  canAcceptBackgroundNotifications?: boolean;
  recovery?: {
    kind:
      | 'clean'
      | 'interrupted_prompt'
      | 'interrupted_turn'
      | 'degraded_history';
    canContinue: boolean;
    cancellationConfirmationId?: string;
  };
  state: {
    models?: unknown;
    modes?: unknown;
    configOptions?: unknown[] | null;
    [key: string]: unknown;
  };
}

/** Local category estimates are independent of the reported totalTokens. （カテゴリごとのローカル見積もりは、報告された totalTokens とは独立している） */
// 【補足】コンテキストウィンドウ使用量の内訳（/context 表示用）。各値はトークン数。
// freeSpace は残り容量、autocompactBuffer は自動圧縮（auto-compaction）のために確保しておく余白。
export interface ServeContextCategoryBreakdown {
  systemPrompt: number;
  builtinTools: number;
  mcpTools: number;
  /** Instructions are separate when present; older producers combine them with memory. （指示ファイルは存在すれば別計上。古い生成側はメモリと合算している） */
  instructionFiles?: number;
  memoryFiles: number;
  skills: number;
  /** Startup prelude outside the skill listing. Absent from older servers. （スキル一覧以外の起動時前置き部分。古いサーバーでは省略） */
  startupContext?: number;
  /**
   * Independent conversation estimate after the startup prelude, never derived
   * from or capped by totalTokens. When `totalTokens` is 0
   * (no provider count yet: after a model switch, `/restore` or a resume) this
   * is a local estimate of the history rather than 0, so the rows include the
   * conversation. Older servers report 0 there.
   *
   * 日本語
   * 起動時前置き部分より後の会話についての独立した見積もりで、totalTokens から導出したり totalTokens で
   * 頭打ちにしたりはしない。`totalTokens` が 0（プロバイダーからの計数がまだ無い: モデル切り替え、`/restore`、
   * 再開の直後）のときは 0 ではなく履歴のローカル見積もりになるので、各行に会話分が含まれる。古いサーバーは
   * その場合 0 を報告する。
   */
  messages: number;
  /** @deprecated Legacy residual; accepted from old servers but no longer emitted or displayed. （旧来の残差。古いサーバーからは受け付けるが、もう出力も表示もしない） */
  unattributed?: number;
  /** Cached prefix tokens; an annotation that overlaps categories. Absent from older servers. （キャッシュ済みプレフィックスのトークン数。各カテゴリと重複する注記的な値。古いサーバーでは省略） */
  cachedTokens?: number;
  freeSpace: number;
  autocompactBuffer: number;
}

export interface ServeContextToolDetail {
  name: string;
  tokens: number;
}

export interface ServeContextMemoryDetail {
  path: string;
  tokens: number;
  /**
   * Absolute on-disk path when the row maps to a file the context preview
   * can open: inside the session workspace, or a global memory file. Absent
   * for synthetic aggregates and instruction files outside that readable
   * scope (parent-directory or extension files). Absent from older servers.
   *
   * 日本語
   * その行がコンテキストプレビューで開けるファイル（セッションのワークスペース内か、グローバルなメモリファイル）
   * に対応する場合の、ディスク上の絶対パス。合成された集計行や、読み取り可能範囲外の指示ファイル（親ディレクトリや
   * 拡張機能のファイル）では省略される。古いサーバーでも省略。
   */
  absolutePath?: string;
}

export interface ServeContextSkillDetail {
  name: string;
  tokens: number;
  loaded?: boolean;
  bodyTokens?: number;
}

// 【補足】コンテキスト使用量の本体（qwen/status/session/context_usage の usage）。totalTokens は
// プロバイダーが報告した現在の使用トークン数、contextWindowSize はモデルのウィンドウサイズ、
// isEstimated はプロバイダーの実数ではなく見積もりかどうか。
export interface ServeSessionContextUsage {
  modelName: string;
  totalTokens: number;
  contextWindowSize: number;
  breakdown: ServeContextCategoryBreakdown;
  builtinTools: ServeContextToolDetail[];
  mcpTools: ServeContextToolDetail[];
  instructionFiles?: ServeContextMemoryDetail[];
  memoryFiles: ServeContextMemoryDetail[];
  skills: ServeContextSkillDetail[];
  isEstimated?: boolean;
  showDetails?: boolean;
}

export interface ServeSessionContextUsageStatus {
  v: typeof STATUS_SCHEMA_VERSION;
  sessionId: string;
  workspaceCwd: string;
  /**
   * Stable workspace root the session was admitted under. Unlike
   * `workspaceCwd` (the live target dir, which moves when a session enters a
   * worktree or `cd`s into a subdirectory), this stays at the registered
   * workspace root, so a client can resolve the owning workspace for file
   * reads. Absent from older servers.
   *
   * 日本語
   * セッションが受け入れられた時の安定したワークスペースルート。`workspaceCwd`（実際の作業ディレクトリで、
   * セッションが worktree に入ったりサブディレクトリへ `cd` したりすると動く）と違い、登録されたワークスペース
   * ルートのまま変わらないので、クライアントはファイル読み取りの際に所有ワークスペースを特定できる。
   * 古いサーバーでは省略。
   */
  workspaceRoot?: string;
  usage: ServeSessionContextUsage;
  formattedText: string;
}

// 【補足】セッションで利用可能なスラッシュコマンド・スキル・ワークフロー機能（qwen/status/session/supported_commands）。
// workflowToolFeatures は子プロセスがサポートする Workflow ツールの機能フラグで、クライアントは
// これを見て UI の操作可否を決める（古い子プロセスとの互換のための機能検出）。
export interface ServeSessionSupportedCommandsStatus {
  v: typeof STATUS_SCHEMA_VERSION;
  sessionId: string;
  availableCommands: AvailableCommand[];
  availableSkills: string[];
  /** Whether Workflow is available for this session. （このセッションで Workflow が利用可能か） */
  workflowsEnabled?: boolean;
  workflowToolFeatures?: {
    sourceRef: boolean;
    agentStepId: boolean;
    workflowStepId: boolean;
    /** Whether `run-saved` reads `args` and `sourceRef` from the request. （`run-saved` がリクエストから `args` と `sourceRef` を読むか） */
    runSavedArgs?: boolean;
    /** Whether the `run-script` action exists. （`run-script` アクションが存在するか） */
    runScript?: boolean;
    /**
     * Whether the session's model may run named workflows only. The host's
     * own `run-saved`, `run-script`, `retry` and `rerun` are not restricted.
     *
     * 日本語
     * セッションのモデルが、名前付きワークフローのみ実行できるかどうか。ホスト自身による `run-saved`、
     * `run-script`、`retry`、`rerun` は制限されない。
     */
    nameOnly?: boolean;
    /**
     * Whether `retry` and `rerun` accept a run restored from history
     * (`isHistorical`), such as one a daemon restart interrupted.
     *
     * 日本語
     * `retry` と `rerun` が、履歴から復元された実行（`isHistorical`。例: デーモンの再起動で中断されたもの）を
     * 受け付けるかどうか。
     */
    retryHistorical?: boolean;
  };
  /** Reusable workflow definitions visible to this session. （このセッションから見える再利用可能なワークフロー定義） */
  savedWorkflows?: Array<{
    name: string;
    /** `extension` definitions are named `<extension>:<workflow>`. （`extension` 由来の定義は `<extension>:<workflow>` という名前になる） */
    source: 'project' | 'user' | 'extension';
  }>;
}

/** Parsed `export const meta` contract of a saved workflow script. （保存済みワークフロースクリプトの `export const meta` 契約を解析したもの） */
export interface ServeSavedWorkflowMeta {
  name: string;
  description: string;
  whenToUse?: string;
  phases?: Array<{ title: string; detail?: string; model?: string }>;
}

/** One saved workflow definition, resolved and read for display. （表示用に解決・読み込みされた、保存済みワークフロー定義 1 件） */
export interface ServeSessionSavedWorkflowDetail {
  v: typeof STATUS_SCHEMA_VERSION;
  sessionId: string;
  name: string;
  source: 'project' | 'user' | 'extension';
  /** Absolute path of the `.js` file the definition was read from. （定義を読み込んだ `.js` ファイルの絶対パス） */
  scriptPath: string;
  /** Full script source, `export const meta` included. （`export const meta` を含むスクリプト全文） */
  script: string;
  /** Parsed meta block, or null when the script declares none or it is malformed. （解析済みの meta ブロック。スクリプトが宣言していないか不正な場合は null） */
  meta: ServeSavedWorkflowMeta | null;
  /** Why `meta` is null although a meta block is present. （meta ブロックがあるのに `meta` が null になった理由） */
  metaError?: string;
}

/**
 * Envelope for one saved-workflow read. `workflow` is null when the name is
 * unknown, the file cannot be read, or Workflow controls are unavailable for
 * the session (untrusted workspace) — the same fail-closed shape on every
 * transport, so clients never need a 404 branch.
 *
 * 日本語
 * 保存済みワークフロー 1 件の読み取り結果のエンベロープ。名前が不明、ファイルが読めない、またはそのセッションで
 * Workflow の操作が利用できない（信頼されていないワークスペース）場合、`workflow` は null になる — どの
 * トランスポートでも同じ「安全側に倒した（fail-closed）」形なので、クライアントは 404 用の分岐を持たなくてよい。
 */
export interface ServeSessionSavedWorkflowStatus {
  v: typeof STATUS_SCHEMA_VERSION;
  sessionId: string;
  name: string;
  workflow: ServeSessionSavedWorkflowDetail | null;
}

// 【補足】LSP（Language Server Protocol）サーバーの状態（qwen/status/session/lsp）。
// セッションが起動した言語サーバーごとの起動状態と、全体の件数集計。
export interface ServeLspServerStatus {
  name: string;
  status: 'NOT_STARTED' | 'IN_PROGRESS' | 'READY' | 'FAILED';
  languages: string[];
  transport?: string;
  command?: string;
  error?: string;
}

export interface ServeSessionLspStatus {
  v: typeof STATUS_SCHEMA_VERSION;
  sessionId: string;
  workspaceCwd: string;
  enabled: boolean;
  configuredServers: number;
  readyServers: number;
  failedServers: number;
  inProgressServers: number;
  notStartedServers: number;
  statusUnavailable?: true;
  initializationError?: string;
  servers: ServeLspServerStatus[];
}

// 【補足】以下はバックグラウンドタスク（qwen/status/session/tasks）の型。タスクの種類は kind で区別され、
// agent（サブエージェント）、shell（バックグラウンドシェル）、monitor（監視プロセス）、workflow（ワークフロー実行）の 4 種。
// エージェントとワークフローは一時停止（paused）があり得るが、プロセス系タスクには無いので状態型を分けている。
export type ServeSessionTaskLifecycleStatus =
  | 'running'
  | 'paused'
  | 'completed'
  | 'failed'
  | 'cancelled';

export type ServeSessionProcessTaskLifecycleStatus =
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface ServeSessionAgentTaskStatus {
  kind: 'agent';
  id: string;
  label: string;
  description: string;
  status: ServeSessionTaskLifecycleStatus;
  startTime: number;
  endTime?: number;
  runtimeMs: number;
  outputFile?: string;
  subagentType?: string;
  isBackgrounded: boolean;
  error?: string;
  resumeBlockedReason?: string;
  stats?: { totalTokens: number; toolUses: number; durationMs: number };
  recentActivities?: Array<{ name: string; description: string; at: number }>;
  prompt?: string;
  /** Tool call in the parent session that launched this agent. （このエージェントを起動した親セッション内のツール呼び出し） */
  toolUseId?: string;
  /**
   * `id` of the agent task that spawned this one; absent for agents
   * launched by the top-level session. Mirrors `AgentTask.parentAgentId`
   * (a `null` there serializes as absent here). Lets clients render the
   * roster as a tree.
   *
   * 日本語
   * このエージェントを起動したエージェントタスクの `id`。トップレベルのセッションが起動したエージェントでは
   * 省略される。`AgentTask.parentAgentId` に対応する（あちらの `null` はここでは省略としてシリアライズされる）。
   * クライアントが一覧をツリーとして描画できるようにする。
   */
  parentAgentId?: string;
  /**
   * Display name (`subagentType`) of the spawning agent, captured at
   * registration time so it survives the parent's eviction. Display-only.
   *
   * 日本語
   * 起動元エージェントの表示名（`subagentType`）。登録時に取り込むので、親が（メモリから）追い出された後も残る。
   * 表示専用。
   */
  parentName?: string;
  /** Launch depth (0-based; 0 = spawned by the top-level session). （起動の深さ。0 始まりで、0 = トップレベルのセッションが起動） */
  depth?: number;
}

export interface ServeSessionShellTaskStatus {
  kind: 'shell';
  id: string;
  label: string;
  description: string;
  status: ServeSessionProcessTaskLifecycleStatus;
  startTime: number;
  endTime?: number;
  runtimeMs: number;
  outputFile?: string;
  command: string;
  cwd: string;
  pid?: number;
  exitCode?: number;
  error?: string;
}

export interface ServeSessionMonitorTaskStatus {
  kind: 'monitor';
  id: string;
  label: string;
  description: string;
  status: ServeSessionProcessTaskLifecycleStatus;
  startTime: number;
  endTime?: number;
  runtimeMs: number;
  command: string;
  pid?: number;
  eventCount: number;
  lastEventTime: number;
  droppedLines: number;
  exitCode?: number;
  error?: string;
  ownerAgentId?: string;
  toolUseId?: string;
}

export interface ServeWorkflowPhaseVisit {
  id: string;
  index: number;
  title: string;
  startedAt: number;
  endedAt?: number;
}

/** A phase the script declares in `meta.phases`, reached or not. （スクリプトが `meta.phases` で宣言したフェーズ。到達したかどうかは問わない） */
export interface ServeWorkflowPlannedPhase {
  title: string;
  detail?: string;
}

export type ServeWorkflowDispatchStatus =
  | 'queued'
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'cached';

export interface ServeWorkflowDispatchStatusEntry {
  stepId?: string;
  workflowCallId?: string;
  id: string;
  phaseVisitId: string | null;
  label: string;
  prompt: string;
  subagentId?: string;
  status: ServeWorkflowDispatchStatus;
  dependsOn: string[];
  queuedAt: number;
  startedAt?: number;
  endedAt?: number;
  error?: string;
}

export interface ServeWorkflowApprovalStatusEntry {
  approvalId: string;
  subagentId: string;
  name: string;
  description: string;
  at: number;
}

interface ServeWorkflowEventBase {
  id: string;
  at: number;
}

// 【補足】ワークフロー実行中に記録されるイベントの判別共用体（type で種類を区別）。
// `A & { ... }` は交差型（intersection type）で、共通の id/at を持つ基底型に種類固有のフィールドを足している。
// Java でいえば共通基底クラス + サブクラス群をデータとして表現したもの。
export type ServeWorkflowEvent =
  | (ServeWorkflowEventBase & {
      type: 'phase-started';
      phaseVisitId: string;
      title: string;
    })
  | (ServeWorkflowEventBase & {
      type: 'phase-completed';
      phaseVisitId: string;
    })
  | (ServeWorkflowEventBase & {
      type:
        | 'dispatch-queued'
        | 'dispatch-started'
        | 'dispatch-completed'
        | 'dispatch-cancelled'
        | 'dispatch-cached';
      dispatchId: string;
    })
  | (ServeWorkflowEventBase & {
      type: 'dispatch-failed';
      dispatchId: string;
      error: string;
    })
  | (ServeWorkflowEventBase & { type: 'log'; message: string })
  | (ServeWorkflowEventBase & {
      type: 'approval-requested' | 'approval-settled';
      name: string;
      dispatchId?: string;
    })
  | (ServeWorkflowEventBase & {
      type: 'workflow-completed' | 'workflow-cancelled';
    })
  | (ServeWorkflowEventBase & {
      type: 'workflow-failed';
      error: string;
    });

/**
 * A workflow run's large-run flag: the first threshold it crossed. Mirrors
 * core's `WorkflowSizeWarning`.
 *
 * 日本語
 * ワークフロー実行の「大規模実行」フラグ: 最初に超えたしきい値を表す。core の `WorkflowSizeWarning` に対応する。
 * 【補足】axis は agents（起動エージェント数）と tokens（トークン消費）のどちらのしきい値を超えたか。
 */
export interface ServeWorkflowSizeWarning {
  axis: 'agents' | 'tokens';
  /** Dispatches issued by the run, excluding journal replays. （実行が発行したディスパッチ数。ジャーナルからの再生分は除く） */
  scheduledAgents: number;
  totalTokens: number;
  projectedTokens: number;
  agentCap: number;
  tokenCap: number;
  /** Whether the agent threshold came from the size guideline setting. （エージェント数のしきい値がサイズガイドライン設定から来たものか） */
  capFromGuideline: boolean;
  at: number;
}

export interface ServeWorkflowCallTrace {
  id: string;
  stepId?: string;
  workflowName?: string;
  status: 'running' | 'completed' | 'failed' | 'cancelled';
  startedAt: number;
  endedAt?: number;
  error?: string;
}

/**
 * Start input for the `run-saved` and `run-script` workflow actions: what to
 * run beyond the definition itself. The control actions (`pause`, `resume`,
 * `retry`, `rerun`, `delete-history`) ignore it — a retry or rerun replays the
 * original run's own `args` and `sourceRef`, which is what makes it the same
 * run rather than a new one.
 *
 * 日本語
 * `run-saved` と `run-script` のワークフローアクションの開始入力: 定義そのもの以外に何を実行するか。
 * 制御アクション（`pause`、`resume`、`retry`、`rerun`、`delete-history`）はこれを無視する — retry や rerun は
 * 元の実行自身の `args` と `sourceRef` を再生する。それによって新しい実行ではなく「同じ実行」になる。
 */
export interface ServeWorkflowActionInput {
  /** Bound to the script's `args` global; any JSON value. （スクリプトのグローバル `args` に束縛される。任意の JSON 値） */
  args?: unknown;
  /**
   * The caller's own definition id and revision, recorded on the run, its
   * journal and its snapshot so a host can tie a run back to what it built.
   *
   * 日本語
   * 呼び出し側自身の定義 ID とリビジョン。実行・そのジャーナル・スナップショットに記録され、ホストは
   * 実行を自分が組み立てたものに結び付けられる。
   */
  sourceRef?: { id: string; revision: string };
  /** `run-script` only: the script source to run. （`run-script` のみ: 実行するスクリプトのソース） */
  script?: string;
}

/**
 * The start input a workflow-action request carries, or `undefined` when it
 * carries none — in which case the request reaching the session runtime is
 * byte-identical to one sent before start input existed.
 *
 * Values are forwarded verbatim rather than checked here: the session runtime
 * that starts the run validates them against the workflow tool's own rules, so
 * every entry point refuses a malformed `sourceRef` with the same text.
 *
 * 日本語
 * ワークフローアクションのリクエストが運ぶ開始入力を返す。何も運んでいなければ `undefined` を返す — その場合、
 * セッションランタイムに届くリクエストは、開始入力という仕組みが存在する前に送られたものとバイト単位で同一になる。
 *
 * 値はここで検査せずそのまま転送する: 実行を開始するセッションランタイムがワークフローツール自身の規則で
 * 検証するので、どの入口からでも不正な `sourceRef` は同じ文言で拒否される。
 * 【補足】呼び出し元: packages/cli/src/serve/routes/session.ts（HTTP ボディ）と
 * packages/cli/src/serve/acp-http/dispatch.ts（ACP over HTTP のパラメータ）。
 * Object.hasOwn でキーの「存在」を見るので、値が null や undefined でもキーがあれば転送される。
 */
export function readServeWorkflowActionInput(
  body: Record<string, unknown>,
): ServeWorkflowActionInput | undefined {
  const input: ServeWorkflowActionInput = {};
  // `args` is any JSON value, `null` included, so presence decides.
  // `args` は `null` を含む任意の JSON 値なので、キーの有無で判断する。
  if (Object.hasOwn(body, 'args')) input.args = body['args'];
  if (Object.hasOwn(body, 'sourceRef')) {
    input.sourceRef = body[
      'sourceRef'
    ] as ServeWorkflowActionInput['sourceRef'];
  }
  if (Object.hasOwn(body, 'script')) {
    input.script = body['script'] as ServeWorkflowActionInput['script'];
  }
  return Object.keys(input).length > 0 ? input : undefined;
}

export interface ServeSessionWorkflowTaskStatus {
  sourceRef?: { id: string; revision: string };
  workflowCalls?: ServeWorkflowCallTrace[];
  workflowCallsTruncated?: boolean;
  kind: 'workflow';
  id: string;
  /** Tool call in the parent session that launched this workflow. （このワークフローを起動した親セッション内のツール呼び出し） */
  toolUseId?: string;
  /** Chat that owns the workflow dispatch transcripts. （ワークフローのディスパッチのトランスクリプトを所有するチャット） */
  parentSessionId?: string;
  /** Saved workflow definition name, when this run came from one. （保存済み定義から実行された場合の、その定義名） */
  workflowName?: string;
  /**
   * Restored from the project snapshot store. `pause` and `resume` do not
   * apply; `delete-history` does, and so do `retry` and `rerun` when
   * `workflowToolFeatures.retryHistorical` is reported.
   *
   * 日本語
   * プロジェクトのスナップショットストアから復元された実行。`pause` と `resume` は適用されない。
   * `delete-history` は適用され、`workflowToolFeatures.retryHistorical` が報告されていれば `retry` と `rerun` も適用される。
   */
  isHistorical?: boolean;
  /**
   * The run was launched with `args` too large for its snapshot to keep. It
   * is one reason for {@link argsUnavailable}, reported separately so a
   * client can say which.
   *
   * 日本語
   * この実行は、スナップショットに保持できないほど大きな `args` で起動された。これは {@link argsUnavailable} の
   * 理由の 1 つで、クライアントがどちらの理由かを示せるよう別に報告される。
   */
  argsOmitted?: true;
  /**
   * The run cannot be retried or rerun from history because its history does
   * not have the `args` to start it with: they were too large to keep
   * (`argsOmitted`), or the snapshot predates keeping them at all and so
   * cannot say whether the run had any. Offer neither action when this is
   * set -- the daemon answers both with `workflow_args_unavailable`.
   *
   * 日本語
   * 履歴に開始用の `args` が無いため、この実行は履歴から retry も rerun もできない: 大きすぎて保持できなかった
   * （`argsOmitted`）か、スナップショットが `args` を保持するようになる以前のもので、そもそも args があったかどうかも
   * 分からない。これが設定されているときはどちらのアクションも提示しないこと — デーモンはどちらにも
   * `workflow_args_unavailable` で応答する。
   */
  argsUnavailable?: true;
  sourceRunId?: string;
  startMode?: 'retry' | 'rerun';
  label: string;
  description: string;
  status: ServeSessionTaskLifecycleStatus | 'pausing';
  startTime: number;
  endTime?: number;
  runtimeMs: number;
  outputFile?: string;
  isBackgrounded: boolean;
  currentPhase: string | null;
  phaseVisits: ServeWorkflowPhaseVisit[];
  /**
   * The phases the script declares in `meta.phases`, in order. Present from
   * the start of the run, so a client can show phases the script has not
   * reached yet; absent when the script declares none, and on daemons that
   * predate the field.
   *
   * 日本語
   * スクリプトが `meta.phases` で宣言したフェーズ（順序どおり）。実行開始時から存在するので、クライアントは
   * スクリプトがまだ到達していないフェーズも表示できる。スクリプトが宣言していない場合や、このフィールドより
   * 前のデーモンでは省略される。
   */
  plannedPhases?: ServeWorkflowPlannedPhase[];
  dispatches: ServeWorkflowDispatchStatusEntry[];
  agentsDispatched: number;
  agentsCompleted: number;
  /**
   * Journaled agent() calls a resume ran live again, because the previous run
   * failed them or was interrupted with them in flight. Absent on snapshots
   * created before respawns were counted; treat as 0.
   *
   * 日本語
   * ジャーナルに記録された agent() 呼び出しのうち、前回の実行で失敗したか実行中に中断されたために、再開時に
   * 改めて実際に実行し直したものの数。再起動回数を数えるようになる前に作られたスナップショットでは省略される。
   * その場合は 0 として扱う。
   */
  agentsRespawned?: number;
  /**
   * Present once the run crossed a large-run threshold; absent while it stays
   * within bounds and on snapshots created before the flag existed.
   *
   * 日本語
   * 実行が大規模実行のしきい値を超えた時点で付く。範囲内に収まっている間や、このフラグが存在する前に
   * 作られたスナップショットでは省略される。
   */
  sizeWarning?: ServeWorkflowSizeWarning;
  tokensSpent: number;
  tokenBudgetTotal: number | null;
  recentLogs: string[];
  /** Ordered runtime facts; absent for snapshots created before event tracing. （順序付きの実行時の事実。イベント追跡導入前に作られたスナップショットでは省略） */
  events?: ServeWorkflowEvent[];
  pendingApprovalCount: number;
  pendingApprovals?: ServeWorkflowApprovalStatusEntry[];
  error?: string;
}

// 【補足】セッションに紐づくスケジュール済みタスク（cron ジョブや自己ペースのループ再開）1 件。
// 時刻はすべてエポックミリ秒、未設定は null。gate は発火前に実行して起動可否を判定するゲートコマンド
// （packages/core/src/services/cron-gate.ts）。
export interface ServeSessionScheduledTaskStatus {
  id: string;
  /** 'cron' for session-scoped cron_create jobs, 'wakeup' for self-paced loop_wakeup. （セッション単位の cron_create ジョブなら 'cron'、自己ペースの loop_wakeup なら 'wakeup'） */
  source: 'cron' | 'wakeup';
  cronExpr: string;
  prompt: string;
  recurring: boolean;
  createdAt: number;
  expiresAt: number | null;
  lastFiredAt: number | null;
  nextRunAt: number | null;
  gate?: string;
  /** False when the owning session's scheduler has been disabled. （所有セッションのスケジューラーが無効化されている場合は false） */
  enabled?: boolean;
}

// 【補足】4 種類のタスク状態のユニオン型。kind を見て switch すれば各型に絞り込める。
export type ServeSessionTaskStatus =
  | ServeSessionAgentTaskStatus
  | ServeSessionShellTaskStatus
  | ServeSessionMonitorTaskStatus
  | ServeSessionWorkflowTaskStatus;

export interface ServeSessionTasksStatus {
  v: typeof STATUS_SCHEMA_VERSION;
  sessionId: string;
  now: number;
  tasks: ServeSessionTaskStatus[];
  /** Active in-memory session-scoped cron jobs and pending loop wakeups. （メモリ上で有効なセッション単位の cron ジョブと、保留中のループ再開） */
  scheduledTasks?: ServeSessionScheduledTaskStatus[];
}

/**
 * Point-in-time detail for one running or retained shell task.
 *
 * The tasks list carries lifecycle facts only; this surface carries the
 * things that need a filesystem read or an OS probe and are therefore fetched
 * on demand by an open detail panel.
 *
 * 日本語
 * 実行中または保持中のシェルタスク 1 件の、ある時点での詳細。
 *
 * タスク一覧はライフサイクル上の事実だけを運ぶ。こちらはファイルシステムの読み取りや OS への問い合わせが
 * 必要な情報を運ぶので、開かれた詳細パネルからオンデマンドで取得される（qwen/status/session/task_runtime）。
 */
export interface ServeSessionShellTaskRuntime {
  /**
   * Resident set size of the shell's process tree, in bytes. Absent when the
   * pid is unknown, the process already exited, or the platform probe failed.
   * Shared pages are counted once per process, so this is an upper bound for
   * "how much this task holds".
   *
   * 日本語
   * シェルのプロセスツリーの常駐セットサイズ（RSS、バイト）。pid が不明、プロセスが既に終了、またはプラットフォームの
   * 問い合わせに失敗した場合は省略。共有ページはプロセスごとに 1 回ずつ数えるので、これは「このタスクがどれだけ
   * 保持しているか」の上限値になる。
   */
  memoryBytes?: number;
  /** Size of the captured stdout/stderr file, in bytes. （取得した stdout/stderr ファイルのサイズ（バイト）） */
  outputBytes?: number;
  /** Epoch ms of the output file's last write. （出力ファイルの最終書き込み時刻（エポックミリ秒）） */
  outputModifiedAt?: number;
  /**
   * Tail of the captured stdout/stderr, sanitized for display. Absent when
   * the file is missing or empty.
   *
   * 日本語
   * 取得した stdout/stderr の末尾部分。表示用にサニタイズ済み。ファイルが無いか空の場合は省略。
   */
  outputTail?: string;
  /** True when `outputTail` starts mid-file (the head was dropped). （`outputTail` がファイルの途中から始まる（先頭が切り捨てられた）場合に true） */
  outputTailTruncated?: boolean;
  /**
   * Read failure message. Fields from a part that did succeed may still be
   * present (the stat and the tail read fail independently).
   *
   * 日本語
   * 読み取り失敗のメッセージ。成功した部分のフィールドは残っている場合がある（stat と末尾読み取りは独立に失敗し得る）。
   */
  outputError?: string;
}

export interface ServeSessionTaskRuntimeStatus {
  v: typeof STATUS_SCHEMA_VERSION;
  sessionId: string;
  taskId: string;
  /** Null when the task is unknown/evicted or is not a shell task. （タスクが不明・追い出し済み、またはシェルタスクでない場合は null） */
  runtime: ServeSessionShellTaskRuntime | null;
}

export interface ServeSessionAgentsStatus {
  v: typeof STATUS_SCHEMA_VERSION;
  sessionId: string;
  now: number;
  tasks: ServeSessionAgentTaskStatus[];
}

// 【補足】サブエージェントの親子関係トレース（qwen/status/session/agent_trace）のノード。
// lineageState は系譜の整合性: complete=根まで辿れる、orphaned=親が見つからない、cycle=循環を検出。
export interface ServeAgentTraceNode {
  agentId: string;
  agentType: string;
  description: string;
  parentSessionId: string;
  parentAgentId: string | null;
  rootAgentId: string;
  toolUseId?: string;
  depth?: number;
  status?: 'running' | 'completed' | 'failed' | 'cancelled' | 'paused';
  createdAt: string;
  lastUpdatedAt?: string;
  lastError?: string;
  lineageState: 'complete' | 'orphaned' | 'cycle';
}

export interface ServeSessionAgentTrace {
  v: typeof STATUS_SCHEMA_VERSION;
  sessionId: string;
  nodes: ServeAgentTraceNode[];
  rootAgentIds: string[];
  warnings: string[];
}

// 【補足】セッション統計（qwen/status/session/stats、/stats 表示用）のうちモデルごとの指標。
// api=リクエスト数・エラー数・累計レイテンシ、tokens=トークン内訳、generation=ストリーミングの時間計測、
// timingSamples=直近レスポンスの計測サンプル、failures=失敗した API 呼び出しの集計。
// TTFT（Time To First Token）は、リクエスト送信から最初のトークン受信までの時間。
export interface ServeSessionStatsModelMetrics {
  api: {
    totalRequests: number;
    totalErrors: number;
    totalLatencyMs: number;
  };
  tokens: {
    prompt: number;
    /** Provider-reported candidate tokens; may already include reasoning. （プロバイダーが報告した候補（出力）トークン数。推論トークンを既に含む場合がある） */
    candidates: number;
    /** Prompt plus all generated output, with reasoning counted once. （プロンプト + 生成出力すべて。推論トークンは 1 回だけ数える） */
    total: number;
    cached: number;
    /** Reasoning tokens, shown as a subset of generated output. （推論（thinking）トークン。生成出力の一部として表示される） */
    thoughts: number;
  };
  /** Streaming timing; absent until a streamed request records its TTFT. （ストリーミングの時間計測。ストリーミングリクエストが TTFT を記録するまでは省略） */
  generation?: {
    /** Streamed requests with a recorded time to first token. （最初のトークンまでの時間を記録したストリーミングリクエストの数） */
    timedRequests: number;
    totalTtftMs: number;
    /**
     * Time from the first to the last visible output, summed over requests
     * whose window is at least 100 ms. With `totalThroughputOutputTokens` it
     * gives the generation-window rate that clients before
     * `totalOutputSpeedDurationMs` show.
     *
     * 日本語
     * 最初の可視出力から最後の可視出力までの時間を、その区間が 100 ms 以上のリクエストについて合計したもの。
     * `totalThroughputOutputTokens` と組み合わせると、`totalOutputSpeedDurationMs` 以前のクライアントが表示する
     * 「生成区間での速度」が得られる。
     */
    totalGenerationDurationMs: number;
    /** Output tokens of the requests in `totalGenerationDurationMs`. （`totalGenerationDurationMs` に含まれるリクエストの出力トークン数） */
    totalThroughputOutputTokens: number;
    /**
     * Time from the first to the last visible output, summed over every timed
     * request like `totalTtftMs`. Absent from older daemons.
     *
     * 日本語
     * 最初の可視出力から最後の可視出力までの時間を、`totalTtftMs` と同様に計測済みの全リクエストについて
     * 合計したもの。古いデーモンでは省略。
     */
    totalTimedGenerationDurationMs?: number;
    /**
     * Output tokens, reasoning counted once, of the timed requests that
     * reported any. Absent from older daemons.
     *
     * 日本語
     * 計測済みリクエストのうち出力トークン数を報告したものの出力トークン数（推論は 1 回だけ数える）。
     * 古いデーモンでは省略。
     */
    totalOutputSpeedTokens?: number;
    /**
     * TTFT plus generation time of the requests in `totalOutputSpeedTokens`:
     * output speed divides the tokens by it. Absent from older daemons.
     *
     * 日本語
     * `totalOutputSpeedTokens` に含まれるリクエストの TTFT + 生成時間。出力速度はトークン数をこれで割って求める。
     * 古いデーモンでは省略。
     */
    totalOutputSpeedDurationMs?: number;
  };
  /**
   * Most recent timed, non-internal responses (oldest first, at most 200).
   * Absent until a streamed response records its timing, and from older
   * daemons.
   *
   * 日本語
   * 直近の、計測済みかつ内部用でないレスポンス（古い順、最大 200 件）。ストリーミングレスポンスが計測値を
   * 記録するまでは省略。古いデーモンでも省略。
   */
  timingSamples?: Array<{
    /** Event time, epoch ms. （イベント時刻（エポックミリ秒）） */
    at: number;
    ttftMs: number;
    /**
     * From the first to the last visible output. Output speed divides
     * `outputTokens` by `ttftMs + generationMs`; for a daemon without
     * `generation.totalOutputSpeedDurationMs`, by `generationMs` when it is at
     * least 100 ms.
     *
     * 日本語
     * 最初の可視出力から最後の可視出力まで。出力速度は `outputTokens` を `ttftMs + generationMs` で割る。
     * `generation.totalOutputSpeedDurationMs` を持たないデーモンの場合は、`generationMs` が 100 ms 以上のときに
     * それで割る。
     */
    generationMs: number;
    /** Reasoning counted once; older daemons sent the provider's count. （推論は 1 回だけ数える。古いデーモンはプロバイダーの数値をそのまま送っていた） */
    outputTokens: number;
    /** Subagent that issued the request; absent for the main conversation. （リクエストを出したサブエージェント。メインの会話では省略） */
    source?: string;
  }>;
  /** Failed API calls; absent until the first failure, and from older daemons. （失敗した API 呼び出し。最初の失敗までは省略。古いデーモンでも省略） */
  failures?: {
    /** Count per HTTP status code, else error type, else `unknown`. （HTTP ステータスコードごとの件数。無ければエラー種別、それも無ければ `unknown`） */
    byKind: Record<string, number>;
    /** Most recent failures, oldest first, at most 50. （直近の失敗。古い順、最大 50 件） */
    recent: Array<{ at: number; kind: string; source?: string }>;
  };
}

// 【補足】ツール名ごとの呼び出し統計。decisions は権限確認での決定（承認・拒否・修正・自動承認）の件数。
export interface ServeSessionStatsToolByName {
  count: number;
  success: number;
  fail: number;
  durationMs: number;
  decisions: {
    accept: number;
    reject: number;
    modify: number;
    auto_accept: number;
  };
}

export interface ServeSessionStatsSkillByName {
  count: number;
  success: number;
  fail: number;
}

/** One subagent invocation's token consumption, with readable labels. （サブエージェント 1 回の呼び出しのトークン消費量。読みやすいラベル付き） */
export interface ServeSessionStatsSource {
  /** Unique invocation id of the subagent. （サブエージェント呼び出しの一意な ID） */
  id: string;
  /** Agent type name (e.g. "general-purpose"). （エージェントの種類名（例: "general-purpose"）） */
  type: string;
  /** Business/task name for this invocation. （この呼び出しの業務/タスク名） */
  name: string;
  tokens: ServeSessionStatsModelMetrics['tokens'];
}

export interface ServeSessionStatsStatus {
  v: typeof STATUS_SCHEMA_VERSION;
  sessionId: string;
  workspaceCwd: string;
  sessionStartTimeMs: number;
  durationMs: number;
  promptCount: number;
  models: Record<string, ServeSessionStatsModelMetrics>;
  /**
   * Per-subagent-invocation token totals, sorted by total tokens desc.
   * `main` conversation calls are excluded — they are the aggregate remainder.
   *
   * 日本語
   * サブエージェント呼び出しごとのトークン合計。合計トークンの降順。`main` の会話による呼び出しは除外される —
   * それは全体から差し引いた残りに当たる。
   */
  sources: ServeSessionStatsSource[];
  tools: {
    totalCalls: number;
    totalSuccess: number;
    totalFail: number;
    totalDurationMs: number;
    byName: Record<string, ServeSessionStatsToolByName>;
  };
  files: {
    totalLinesAdded: number;
    totalLinesRemoved: number;
  };
  skills: {
    totalCalls: number;
    totalSuccess: number;
    totalFail: number;
    byName: Record<string, ServeSessionStatsSkillByName>;
  };
}

/**
 * Workspace memory + agents read surfaces.
 *
 * Both shapes mirror the `kind / status / error? / errorKind? / hint?`
 * cell pattern that The mcp/skills/providers status structures use,
 * so the SDK reducer can render any of these with one pattern.
 *
 * 日本語
 * ワークスペースのメモリ + エージェントの読み取り面。
 *
 * どちらの形も、mcp/skills/providers の状態構造が使っている `kind / status / error? / errorKind? / hint?` の
 * セルパターンに揃えてあるので、SDK のリデューサーはこれらをすべて 1 つのパターンで描画できる。
 */

export type ServeContextFileScope = 'workspace' | 'global';

export interface ServeWorkspaceMemoryFile {
  kind: 'memory_file';
  /** Absolute path to the discovered memory file. （見つかったメモリファイルの絶対パス） */
  path: string;
  /**
   * 'workspace' for files under the bound workspace tree, 'global' for
   * `~/.qwen/QWEN.md` style entries. Helps adapters render scope chips.
   *
   * 日本語
   * 紐づいたワークスペースツリー配下のファイルなら 'workspace'、`~/.qwen/QWEN.md` のようなものなら 'global'。
   * アダプターがスコープのチップを描画するのに役立つ。
   */
  scope: ServeContextFileScope;
  /** Size in bytes of the file's serialized contents on disk. （ディスク上のファイル内容のサイズ（バイト）） */
  bytes: number;
  /**
   * File text, present only when the caller asked for content
   * (`GET /workspace/memory?content=true`), the read succeeded, and the
   * on-disk bytes are valid BOM-free UTF-8. A `mode:'replace'` client may
   * treat it as the file's full text. Absent for non-UTF-8 or BOM'd
   * files (a lossy decode is never served as replaceable text) and for
   * reads that raced a concurrent write.
   *
   * 日本語
   * ファイルのテキスト。呼び出し側が内容を要求し（`GET /workspace/memory?content=true`）、読み取りが成功し、
   * ディスク上のバイト列が BOM なしの正しい UTF-8 である場合にのみ付く。`mode:'replace'` のクライアントは
   * これをファイルの全文として扱ってよい。UTF-8 でない・BOM 付きのファイル（情報が欠けるデコード結果を
   * 置き換え可能なテキストとして渡すことは決してしない）や、同時書き込みと競合した読み取りでは省略される。
   */
  content?: string;
  /**
   * Present and true when `content` stops at the daemon's read cap, the
   * read raced a concurrent write, or the on-disk bytes are not BOM-free
   * UTF-8. `content` is omitted for the latter two cases; retrying
   * unchanged bytes cannot repair an encoding issue.
   *
   * 日本語
   * `content` がデーモンの読み取り上限で途切れている、読み取りが同時書き込みと競合した、またはディスク上の
   * バイト列が BOM なしの UTF-8 でない場合に true として付く。後ろ 2 つの場合 `content` は省略される。
   * 変わっていないバイト列を再試行してもエンコーディングの問題は直らない。
   */
  truncated?: boolean;
}

export interface ServeWorkspaceMemoryStatus {
  v: typeof STATUS_SCHEMA_VERSION;
  workspaceCwd: string;
  initialized: boolean;
  files: ServeWorkspaceMemoryFile[];
  /** Total bytes across all hierarchical files (sum of `files[].bytes`). （階層的に読み込まれた全ファイルの合計バイト数（`files[].bytes` の合計）） */
  totalBytes: number;
  /**
   * Number of merged QWEN.md / AGENTS.md files the loader pulled in.
   * Mirrors `LoadServerHierarchicalMemoryResponse.fileCount`.
   *
   * 日本語
   * ローダーが取り込んでマージした QWEN.md / AGENTS.md ファイルの数。
   * `LoadServerHierarchicalMemoryResponse.fileCount` に対応する。
   */
  fileCount: number;
  /** Baseline path-rule count from `.qwen/rules/`. （`.qwen/rules/` 由来の基本パスルール数） */
  ruleCount: number;
  errors?: ServeStatusCell[];
}

/**
 * Storage level for a subagent definition surfaced through
 * `GET /workspace/agents` and the per-`agentType` detail route.
 *
 * `project` / `user` / `builtin` are the values the daemon actually
 * returns today. `extension` and `session` are forward-compat slots:
 * the daemon-scoped `SubagentManager` runs against a stub `Config`
 * whose `getActiveExtensions()` returns `[]`, and session-level
 * subagents live in a runtime-only cache no CRUD route reads.
 * Mirrors `DaemonAgentLevel` in `@qwen-code/sdk` so route + SDK
 * consumers see the same forward-compat union.
 *
 * 日本語
 * `GET /workspace/agents` と `agentType` ごとの詳細ルートで表に出る、サブエージェント定義の保存レベル。
 *
 * `project` / `user` / `builtin` は、現在デーモンが実際に返す値。`extension` と `session` は将来互換のための枠:
 * デーモン単位の `SubagentManager` は `getActiveExtensions()` が `[]` を返すスタブの `Config` に対して動き、
 * セッションレベルのサブエージェントはどの CRUD ルートも読まない実行時専用キャッシュにある。
 * `@qwen-code/sdk` の `DaemonAgentLevel` と対応しており、ルートと SDK の利用者が同じ将来互換のユニオン型を見る。
 */
export type ServeAgentLevel =
  | 'project'
  | 'user'
  | 'builtin'
  | 'extension'
  | 'session';

export interface ServeWorkspaceAgentSummary {
  kind: 'agent';
  name: string;
  description: string;
  level: ServeAgentLevel;
  isBuiltin: boolean;
  /** Whether this agent restricts the tool set via `tools:` frontmatter. （このエージェントが `tools:` フロントマターでツール集合を制限しているか） */
  hasTools: boolean;
  tools?: string[];
  disallowedTools?: string[];
  model?: string;
  color?: string;
  background?: boolean;
  approvalMode?: string;
  permissionMode?: string;
  maxTurns?: number;
  mcpServerNames?: string[];
  hookEvents?: string[];
  runConfig?: { max_time_minutes?: number; max_turns?: number };
  extensionName?: string;
  /** Absolute path to the file backing this agent (or sentinel for built-ins). （このエージェントの元になっているファイルの絶対パス（組み込みエージェントでは番兵値）） */
  filePath?: string;
}

// 【補足】一覧用の Summary に、詳細ルートでのみ返すシステムプロンプト本文・MCP サーバー定義・フック定義を加えたもの。
export interface ServeWorkspaceAgentDetail extends ServeWorkspaceAgentSummary {
  systemPrompt: string;
  mcpServers?: Record<string, unknown>;
  hooks?: Record<string, unknown>;
}

export interface ServeWorkspaceAgentsStatus {
  v: typeof STATUS_SCHEMA_VERSION;
  workspaceCwd: string;
  agents: ServeWorkspaceAgentSummary[];
  errors?: ServeStatusCell[];
}

// ---------------------------------------------------------------------------
// Issue #4514 T3.9: workspace + session hooks diagnostic surfaces.
// ---------------------------------------------------------------------------
// Issue #4514 T3.9: ワークスペース + セッションのフック診断面。

// 【補足】フックの matcher（どの対象に反応するかの絞り込み条件）が何に対して照合されるかの種類。
// 例: toolName ならツール名、filePath ならファイルパスで照合する。
export type ServeHookMatcherKind =
  | 'toolName'
  | 'agentType'
  | 'trigger'
  | 'sessionTrigger'
  | 'error'
  | 'notificationType'
  | 'commandName'
  | 'filePath';

export interface ServeHookEventMeta {
  description: string;
  matcherKind?: ServeHookMatcherKind;
}

// 【補足】以下はフック設定の種類別の型。type で判別する: command（シェルコマンド実行）、http（HTTP 送信）、
// function（プログラム内関数）、prompt（LLM へのプロンプト）、そして未知の type 用の ServeUnknownHookConfig。
export interface ServeCommandHookConfig {
  type: 'command';
  command: string;
  name?: string;
  description?: string;
  timeout?: number;
  env?: Record<string, string>;
  async?: boolean;
  shell?: 'bash' | 'powershell';
  statusMessage?: string;
}

export interface ServeHttpHookConfig {
  type: 'http';
  url: string;
  name?: string;
  description?: string;
  timeout?: number;
  headers?: Record<string, string>;
  allowedEnvVars?: string[];
  if?: string;
  statusMessage?: string;
  once?: boolean;
}

export interface ServeFunctionHookConfig {
  type: 'function';
  id?: string;
  name?: string;
  description?: string;
  timeout?: number;
  errorMessage?: string;
  statusMessage?: string;
}

export interface ServePromptHookConfig {
  type: 'prompt';
  prompt: string;
  name?: string;
  description?: string;
  timeout?: number;
  model?: string;
  statusMessage?: string;
}

export interface ServeUnknownHookConfig {
  type: string;
  name?: string;
  description?: string;
  timeout?: number;
  statusMessage?: string;
}

export type ServeHookConfig =
  | ServeCommandHookConfig
  | ServeHttpHookConfig
  | ServeFunctionHookConfig
  | ServePromptHookConfig
  | ServeUnknownHookConfig;

export type ServeHookSource =
  | 'project'
  | 'user'
  | 'system'
  | 'extensions'
  | 'session';

export interface ServeHookEntry {
  kind: 'hook';
  eventName: string;
  config: ServeHookConfig;
  source: ServeHookSource;
  matcher?: string;
  sequential?: boolean;
  enabled: boolean;
  /** Why a disabled hook is off; absent when enabled or the reason is entry-local. （無効なフックが無効になっている理由。有効な場合や、理由がそのエントリ固有の場合は省略） */
  disabledReason?: string;
  hookId?: string;
  skillRoot?: string;
}

export interface ServeWorkspaceHooksStatus {
  v: typeof STATUS_SCHEMA_VERSION;
  workspaceCwd: string;
  initialized: boolean;
  disabled: boolean;
  hooks: ServeHookEntry[];
  events: Record<string, ServeHookEventMeta>;
  /**
   * The workspace's project hooks await the user's approval decision. A
   * client renders its approval affordance from this flag and records the
   * decision via SERVE_CONTROL_EXT_METHODS.projectHooksApprove.
   *
   * 日本語
   * ワークスペースのプロジェクトフックが、ユーザーの承認決定を待っている。クライアントはこのフラグから承認 UI を描画し、
   * 決定を SERVE_CONTROL_EXT_METHODS.projectHooksApprove で記録する。
   */
  pendingApproval?: boolean;
  /** Sanitized display lines of the withheld hooks, for the approval prompt. （承認プロンプト用の、保留中フックのサニタイズ済み表示行） */
  pendingApprovalHooks?: string[];
  /**
   * The canonical hash of the block this prompt renders. The client echoes
   * it back with the decision so the daemon binds that decision to the
   * exact block the user reviewed; a block that changed since the render
   * stays pending instead of being approved unseen.
   *
   * 日本語
   * このプロンプトが描画するブロックの正規化ハッシュ。クライアントは決定と一緒にこれをそのまま返すので、デーモンは
   * その決定をユーザーが実際に確認したブロックに結び付けられる。描画後に変更されたブロックは、見られないまま
   * 承認されるのではなく保留のままになる（TOCTOU 対策）。
   */
  pendingApprovalHash?: string;
  errors?: ServeStatusCell[];
}

export interface ServeSessionHooksStatus {
  v: typeof STATUS_SCHEMA_VERSION;
  sessionId: string;
  workspaceCwd: string;
  disabled: boolean;
  hooks: ServeHookEntry[];
  errors?: ServeStatusCell[];
}

// 【補足】ACP 子プロセスが未起動のときに返す、フックイベントの説明一覧。`Record<HookEventName, ...>` 型なので、
// core の HookEventName にイベントが追加されるとここが未定義でコンパイルエラーになり、追従漏れを防げる。
// description は UI に表示される英語文字列（実行時の値なので翻訳しない）。
export const IDLE_HOOK_EVENTS: Record<HookEventName, ServeHookEventMeta> = {
  PreToolUse: { description: 'Before tool execution', matcherKind: 'toolName' },
  PostToolUse: { description: 'After tool execution', matcherKind: 'toolName' },
  PostToolUseFailure: {
    description: 'After tool execution fails',
    matcherKind: 'toolName',
  },
  PostToolBatch: { description: 'After a batch of tool calls resolves' },
  Notification: {
    description: 'When notifications are sent',
    matcherKind: 'notificationType',
  },
  UserPromptSubmit: { description: 'When the user submits a prompt' },
  UserPromptExpansion: {
    description: 'When a slash command expands into a prompt',
    matcherKind: 'commandName',
  },
  SessionStart: {
    description: 'When a new session is started',
    matcherKind: 'sessionTrigger',
  },
  MessageDisplay: {
    description: 'Repeatedly, as the assistant reply streams',
  },
  Stop: { description: 'Right before Qwen Code concludes its response' },
  SubagentStart: {
    description: 'When a subagent is started',
    matcherKind: 'agentType',
  },
  SubagentStop: {
    description: 'Right before a subagent concludes its response',
    matcherKind: 'agentType',
  },
  PreCompact: {
    description: 'Before conversation compaction',
    matcherKind: 'trigger',
  },
  PostCompact: {
    description: 'After conversation compaction',
    matcherKind: 'trigger',
  },
  SessionEnd: {
    description: 'When a session is ending',
    matcherKind: 'sessionTrigger',
  },
  SessionDelete: {
    description: 'After an explicitly selected session is deleted',
  },
  PermissionRequest: {
    description: 'When a permission dialog is displayed',
    matcherKind: 'toolName',
  },
  PermissionDenied: {
    description: 'When a tool call is denied',
    matcherKind: 'toolName',
  },
  StopFailure: {
    description: 'When the turn ends due to an API error',
    matcherKind: 'error',
  },
  TodoCreated: { description: 'When a new todo item is created' },
  TodoCompleted: { description: 'When a todo item is marked as completed' },
  InstructionsLoaded: {
    description: 'When an instruction or context file is loaded',
    matcherKind: 'filePath',
  },
  FileChanged: {
    description: 'When a watched file is added, changed, or deleted',
    matcherKind: 'filePath',
  },
};

// ---------------------------------------------------------------------------
// Workspace extensions diagnostic surface.
// ---------------------------------------------------------------------------
// ワークスペースの拡張機能の診断面。

// 【補足】拡張機能のインストール方式と、どのエコシステム由来の形式か（originSource: Qwen Code 独自、
// Claude / Gemini / Qoder 互換、AgentPlugins）。
export type ServeExtensionInstallType =
  | 'git'
  | 'local'
  | 'link'
  | 'github-release'
  | 'npm'
  | 'archive-url'
  | 'snapshot';

export type ServeExtensionOriginSource =
  | 'QwenCode'
  | 'Claude'
  | 'Gemini'
  | 'Qoder'
  | 'AgentPlugins';

export interface ServeExtensionCapabilities {
  mcpServerCount: number;
  skillCount: number;
  agentCount: number;
  hookCount: number;
  commandCount: number;
  contextFileCount: number;
  channelCount: number;
  hasSettings: boolean;
}

export type ServeExtensionUpdateState =
  | 'checking for updates'
  | 'updated, needs restart'
  | 'updated with warnings'
  | 'updating'
  | 'updated'
  | 'update available'
  | 'up to date'
  | 'error'
  | 'not updatable'
  | 'unknown';

export interface ServeExtensionDetails {
  mcpServers: string[];
  commands: string[];
  skills: string[];
  agents: string[];
  contextFiles: string[];
  settings: string[];
}

export interface ServeExtensionEntry {
  kind: 'extension';
  id: string;
  name: string;
  displayName?: string;
  description?: string;
  version: string;
  isActive: boolean;
  path: string;
  source?: string;
  installType?: ServeExtensionInstallType;
  originSource?: ServeExtensionOriginSource;
  ref?: string;
  autoUpdate?: boolean;
  credentialPersistence?: 'stored' | 'one_time';
  updateState?: ServeExtensionUpdateState;
  capabilities: ServeExtensionCapabilities;
  details?: ServeExtensionDetails;
}

export interface ServeWorkspaceExtensionsStatus {
  v: typeof STATUS_SCHEMA_VERSION;
  workspaceCwd: string;
  initialized: boolean;
  extensions: ServeExtensionEntry[];
  errors?: ServeStatusCell[];
}

// 【補足】`Omit<T, K>` は T から K のプロパティを除いた型を作るユーティリティ型。一覧表示用に
// 重い capabilities/details を除いた軽量版の型を定義している。
export type ServeExtensionSummary = Omit<
  ServeExtensionEntry,
  'capabilities' | 'details'
>;

export type ServeWorkspaceExtensionSummaries = Omit<
  ServeWorkspaceExtensionsStatus,
  'extensions'
> & { extensions: ServeExtensionSummary[] };

// 【補足】以下の createIdle*Status 群は、ACP 子プロセスがまだ起動していない（アイドルな）ワークスペースに対して
// HTTP ルートが返す「空の」応答を作る。initialized: false で「まだ情報が無い」ことを示し、
// クライアントが 404 やエラー扱いせずに描画できるようにする。主な利用元は bridgeClient.ts / packages/cli/src/serve。
export function createIdleWorkspaceExtensionsStatus(
  workspaceCwd: string,
): ServeWorkspaceExtensionsStatus {
  return {
    v: STATUS_SCHEMA_VERSION,
    workspaceCwd,
    initialized: false,
    extensions: [],
  };
}

export function createIdleWorkspaceHooksStatus(
  workspaceCwd: string,
): ServeWorkspaceHooksStatus {
  return {
    v: STATUS_SCHEMA_VERSION,
    workspaceCwd,
    initialized: false,
    disabled: false,
    hooks: [],
    events: IDLE_HOOK_EVENTS,
  };
}

export function createIdleWorkspaceMemoryStatus(
  workspaceCwd: string,
): ServeWorkspaceMemoryStatus {
  return {
    v: STATUS_SCHEMA_VERSION,
    workspaceCwd,
    initialized: false,
    files: [],
    totalBytes: 0,
    fileCount: 0,
    ruleCount: 0,
  };
}

export function createIdleWorkspaceAgentsStatus(
  workspaceCwd: string,
): ServeWorkspaceAgentsStatus {
  return {
    v: STATUS_SCHEMA_VERSION,
    workspaceCwd,
    agents: [],
  };
}

export function createIdleWorkspaceMcpStatus(
  workspaceCwd: string,
): ServeWorkspaceMcpStatus {
  // The budget feature: an idle workspace has zero live clients and no enforcement
  // pressure. `budgetMode` is `'off'` (regardless of how the operator
  // configured it) because no discovery has run, so no reservation
  // could have happened. `budgets` is an empty array, not absent —
  // the daemon DOES support the surface, the snapshot just has
  // nothing to report yet. Older daemons omitting the array entirely
  // are still spec-compliant; consumers default-coalesce to `[]`.
  // 予算機能: アイドルなワークスペースは稼働中クライアントが 0 で、強制の圧力も無い。`budgetMode` は
  // （運用者がどう設定したかに関係なく）`'off'` にする。まだ探索が走っていないので予約も起こり得ないため。
  // `budgets` は省略ではなく空配列 — デーモンはこの面をサポートしているが、スナップショットにまだ報告する
  // 内容が無いだけ。配列自体を省略する古いデーモンも仕様には準拠しており、利用者は既定で `[]` に読み替える。
  return {
    v: STATUS_SCHEMA_VERSION,
    workspaceCwd,
    initialized: false,
    discoveryState: 'not_started',
    servers: [],
    clientCount: 0,
    budgetMode: 'off',
    budgets: [],
  };
}

export function createIdleWorkspaceSkillsStatus(
  workspaceCwd: string,
): ServeWorkspaceSkillsStatus {
  return {
    v: STATUS_SCHEMA_VERSION,
    workspaceCwd,
    initialized: false,
    skills: [],
  };
}

export function createIdleWorkspaceProvidersStatus(
  workspaceCwd: string,
): ServeWorkspaceProvidersStatus {
  return {
    v: STATUS_SCHEMA_VERSION,
    workspaceCwd,
    initialized: false,
    providers: [],
  };
}

/**
 * Idle envelope for `/workspace/env` when the bridge
 * has no `DaemonStatusProvider` injected (Mode A in-process consumers,
 * tests, embedded callers that don't need daemon-host cells). Single
 * construction site so future optional-field additions to
 * `ServeWorkspaceEnvStatus` only need updating in one place — the
 * production builder in `cli/src/serve/env-snapshot.ts buildEnvStatusFromProcess`
 * and this helper would otherwise diverge silently (TS won't flag a
 * missing optional field).
 *
 * Note: `initialized: true` matches `buildEnvStatusFromProcess` —
 * the daemon answers env from `process.*` state without consulting
 * ACP, so even an "empty" envelope is initialized.
 *
 * 日本語
 * ブリッジに `DaemonStatusProvider` が注入されていない場合（Mode A のプロセス内利用者、テスト、デーモンホストの
 * セルを必要としない埋め込み呼び出し元）の `/workspace/env` 用アイドルエンベロープ。生成箇所を 1 つにまとめて
 * あるので、将来 `ServeWorkspaceEnvStatus` に任意フィールドを追加しても 1 箇所の更新で済む — そうしないと
 * `cli/src/serve/env-snapshot.ts` の本番用ビルダー `buildEnvStatusFromProcess` とこのヘルパーが黙って食い違って
 * しまう（TS は任意フィールドの欠落を指摘しない）。
 *
 * 注意: `initialized: true` は `buildEnvStatusFromProcess` に合わせている — デーモンは ACP に問い合わせず
 * `process.*` の状態から env に答えるので、「空」のエンベロープでも初期化済みとなる。
 */
export function createIdleEnvStatus(
  workspaceCwd: string,
  acpChannelLive: boolean,
): ServeWorkspaceEnvStatus {
  return {
    v: STATUS_SCHEMA_VERSION,
    workspaceCwd,
    initialized: true,
    acpChannelLive,
    cells: [],
  };
}

/**
 * Discriminant for diagnostic cells emitted by `/workspace/env`.
 * `env_var` cells are presence-only (the daemon never echoes secret values
 * even when redacted). The other kinds expose non-sensitive values like
 * runtime tag, platform, redacted proxy host, and sandbox profile name.
 *
 * 日本語
 * `/workspace/env` が出す診断セルの判別子。`env_var` セルは存在の有無のみ（デーモンは秘密の値を、たとえ伏字に
 * してでも決して返さない）。他の種類は、ランタイムのタグ、プラットフォーム、伏字化したプロキシホスト、
 * サンドボックスのプロファイル名といった機微でない値を公開する。
 */
export type ServeEnvKind =
  | 'runtime'
  | 'platform'
  | 'sandbox'
  | 'proxy'
  | 'env_var'
  | 'memory';

export interface ServeEnvCell extends ServeStatusCell {
  kind: ServeEnvKind;
  /** Stable identifier within the kind (e.g. env-var name, proxy var name). （種類内で安定した識別子（例: 環境変数名、プロキシ変数名）） */
  name: string;
  present?: boolean;
  /** Non-sensitive value; ALWAYS omitted for kind='env_var'. （機微でない値。kind='env_var' では常に省略される） */
  value?: string;
}

export interface ServeWorkspaceEnvStatus {
  v: typeof STATUS_SCHEMA_VERSION;
  workspaceCwd: string;
  /** Always true — the daemon answers env without consulting ACP. （常に true — デーモンは ACP に問い合わせずに env に答える） */
  initialized: true;
  /** Whether an ACP channel is currently live; informational only. （ACP チャネルが現在稼働中か。参考情報のみ） */
  acpChannelLive: boolean;
  cells: ServeEnvCell[];
  errors?: ServeStatusCell[];
}

export interface ServeWorkspaceToolStatus {
  name: string;
  displayName?: string;
  description?: string;
  enabled: boolean;
}

export interface ServeWorkspaceToolsStatus {
  v: typeof STATUS_SCHEMA_VERSION;
  workspaceCwd: string;
  initialized: true;
  acpChannelLive: boolean;
  tools: ServeWorkspaceToolStatus[];
  errors?: ServeStatusCell[];
}

/**
 * Discriminant for diagnostic cells emitted by `/workspace/preflight`. Cells
 * with `locality: 'daemon'` are answered by the bridge process directly and
 * are always populated. Cells with `locality: 'acp'` require a live ACP child
 * — when the daemon is idle they are emitted with `status: 'not_started'`.
 *
 * 日本語
 * `/workspace/preflight`（事前チェック）が出す診断セルの判別子。`locality: 'daemon'` のセルはブリッジのプロセスが
 * 直接答えるので常に値が入る。`locality: 'acp'` のセルは稼働中の ACP 子プロセスを必要とする — デーモンが
 * アイドルなときは `status: 'not_started'` で出力される。
 */
export type ServePreflightKind =
  | 'node_version'
  | 'cli_entry'
  | 'workspace_dir'
  | 'ripgrep'
  | 'git'
  | 'npm'
  | 'auth'
  | 'mcp_discovery'
  | 'skills'
  | 'providers'
  | 'tool_registry'
  | 'egress';

export interface ServePreflightCell extends ServeStatusCell {
  kind: ServePreflightKind;
  locality: 'daemon' | 'acp';
  /** Free-form structured detail (versions, counts, etc.). Never carries secret values. （自由形式の構造化された詳細（バージョン、件数など）。秘密の値は決して含めない） */
  detail?: Record<string, unknown>;
}

export interface ServeWorkspacePreflightStatus {
  v: typeof STATUS_SCHEMA_VERSION;
  workspaceCwd: string;
  /** Always true — daemon-level cells are populated regardless of ACP state. （常に true — デーモンレベルのセルは ACP の状態に関係なく値が入る） */
  initialized: true;
  acpChannelLive: boolean;
  cells: ServePreflightCell[];
  errors?: ServeStatusCell[];
}

/**
 * The six preflight kinds that require a live ACP child to populate. Shared
 * between `createIdleAcpPreflightCells` (idle placeholder) and the
 * ACP-side `buildAcpPreflightCells` builder so the two sides cannot drift
 * — a future contributor adding a new ACP kind in one place sees the
 * other surface immediately.
 *
 * 日本語
 * 値を埋めるのに稼働中の ACP 子プロセスが必要な 6 種類のプリフライト種別。`createIdleAcpPreflightCells`（アイドル時の
 * プレースホルダー）と ACP 側の `buildAcpPreflightCells` ビルダーで共有しているので、両者は食い違えない — 将来
 * 誰かが片方に新しい ACP 種別を追加すれば、もう片方にもすぐ影響が現れる。
 * 【補足】`as const satisfies readonly ServePreflightKind[]` は、リテラル型を保ったまま（as const）、
 * 各要素が ServePreflightKind に含まれることをコンパイル時に検査する（satisfies は型を変えずに検査だけ行う）。
 */
export const ACP_PREFLIGHT_KINDS = [
  'auth',
  'mcp_discovery',
  'skills',
  'providers',
  'tool_registry',
  'egress',
] as const satisfies readonly ServePreflightKind[];

/**
 * The narrow union of ACP-locality preflight kinds. Useful for callers
 * that need to dispatch on every ACP kind exhaustively (e.g. the
 * `Record<AcpPreflightKind, …>` builder map in `acpAgent.ts`).
 *
 * 日本語
 * ACP 側で答えるプリフライト種別だけに絞ったユニオン型。すべての ACP 種別を網羅的に振り分ける必要がある
 * 呼び出し側（例: `acpAgent.ts` の `Record<AcpPreflightKind, …>` のビルダーマップ）で役立つ。
 */
export type AcpPreflightKind = (typeof ACP_PREFLIGHT_KINDS)[number];

/**
 * Idle ACP cells: emitted when the daemon has no live ACP child. The bridge
 * stitches these in alongside its daemon-level cells so `/workspace/preflight`
 * always returns a complete cell set without spawning a child.
 *
 * 日本語
 * アイドル時の ACP セル: デーモンに稼働中の ACP 子プロセスが無いときに出力される。ブリッジはこれをデーモン
 * レベルのセルと一緒に縫い合わせるので、`/workspace/preflight` は子を起動しなくても常に完全なセル集合を返す。
 */
export function createIdleAcpPreflightCells(): ServePreflightCell[] {
  return ACP_PREFLIGHT_KINDS.map((kind) => ({
    kind,
    status: 'not_started' as const,
    locality: 'acp' as const,
    hint: 'spawn a session to populate',
  }));
}

// 【補足】mapDomainErrorToErrorKind で使う分類表。SkillError の code が解析系なら parse_error、
// ファイル系なら missing_file、Node の fs エラー code（ENOENT=存在しない、EACCES/EPERM=権限なし）なら missing_file。
const SKILL_PARSE_CODES: ReadonlySet<string> = new Set([
  'PARSE_ERROR',
  'INVALID_CONFIG',
  'INVALID_NAME',
]);

const SKILL_FILE_CODES: ReadonlySet<string> = new Set([
  'FILE_ERROR',
  'NOT_FOUND',
]);

const FS_MISSING_CODES: ReadonlySet<string> = new Set([
  'ENOENT',
  'EACCES',
  'EPERM',
]);

// `ModelConfigError` subclasses live inside core's models module and are not
// re-exported on the public package surface. We classify them by the `name`
// field that each subclass sets via `this.name = new.target.name`.
// `ModelConfigError` のサブクラスは core の models モジュール内にあり、パッケージの公開面からは再 export されていない。
// そこで、各サブクラスが `this.name = new.target.name` で設定する `name` フィールドで分類する。
const MODEL_CONFIG_ERROR_NAMES: ReadonlySet<string> = new Set([
  'StrictMissingCredentialsError',
  'StrictMissingModelIdError',
  'MissingApiKeyError',
  'MissingModelError',
  'MissingBaseUrlError',
  'MissingAnthropicBaseUrlEnvError',
]);

/**
 * Map a thrown domain error onto one of the closed `ServeErrorKind` literals
 * so diagnostic cells can render structured remediation. Recognition is
 * `instanceof`-based for bridge-owned errors; cross-package classes
 * (`SkillError`, `TrustGateError`, model-config) are matched by `.code` or
 * `.name` because bundle duplication can break `instanceof` symmetry.
 *
 * Returns `undefined` when no rule matches; callers should leave `errorKind`
 * unset rather than coercing an unrelated error into a misleading category.
 *
 * 日本語
 * 投げられたドメインエラーを、閉じた `ServeErrorKind` リテラルのいずれかに対応付ける。これにより診断セルは構造化された
 * 対処法を表示できる。ブリッジ所有のエラーは `instanceof` で判別する。パッケージをまたぐクラス（`SkillError`、
 * `TrustGateError`、モデル設定系）は、バンドル時の重複で `instanceof` の対称性が崩れ得るため `.code` や `.name` で照合する。
 *
 * どの規則にも一致しなければ `undefined` を返す。呼び出し側は、無関係なエラーを誤解を招く分類へ無理に当てはめず、
 * `errorKind` を未設定のままにすべき。
 * 【補足】判定順序が重要: SessionRestoreTimeoutError は BridgeTimeoutError のサブクラスなので先に判定する。
 */
export function mapDomainErrorToErrorKind(
  err: unknown,
): ServeErrorKind | undefined {
  if (err instanceof SessionRestoreTimeoutError) return 'restore_timeout';
  if (err instanceof BridgeTimeoutError) return 'init_timeout';
  if (err instanceof BridgeChannelClosedError) return 'protocol_error';
  if (err instanceof MissingCliEntryError) return 'missing_binary';
  // `SkillError` is defined in `@qwen-code/qwen-code-core/skills`; same
  // cross-package bundling concern as `TrustGateError` below — when this
  // function is consumed from outside the monorepo (or under a bundler
  // that doesn't dedupe `file:` workspace deps), the `SkillError` class
  // identity at the throw site (cli's `SkillManager`) can diverge from
  // the one resolved here through acp-bridge's `@qwen-code/qwen-code-core`
  // dependency, silently making `instanceof` return `false` and
  // dropping the skill `errorKind` classification on diagnostic cells.
  // The `OR .name === 'SkillError'` branch keeps classification working
  // regardless of which copy of the class the value carries.
  //
  // 日本語
  // `SkillError` は `@qwen-code/qwen-code-core/skills` で定義されている。下の `TrustGateError` と同じく
  // パッケージをまたぐバンドルの問題がある — この関数がモノレポの外から使われる場合（または `file:` 指定の
  // ワークスペース依存を重複排除しないバンドラー下では）、throw した側（cli の `SkillManager`）の `SkillError` クラスと、
  // acp-bridge が依存する `@qwen-code/qwen-code-core` 経由でここで解決されるクラスが別物になり得る。すると
  // `instanceof` が黙って `false` を返し、診断セルのスキル用 `errorKind` 分類が失われる。
  // `OR .name === 'SkillError'` の分岐により、値がどちらのクラスのコピーを持っていても分類が機能する。

  if (
    err instanceof SkillError ||
    (err as Error | undefined)?.name === 'SkillError'
  ) {
    const code = (err as { code?: string }).code;
    if (code && SKILL_PARSE_CODES.has(code)) return 'parse_error';
    if (code && SKILL_FILE_CODES.has(code)) return 'missing_file';
    return undefined;
  }
  if (err instanceof SyntaxError) return 'parse_error';
  if (!(err instanceof Error)) return undefined;
  // `TrustGateError` is defined in `@qwen-code/qwen-code-core/config`; we
  // match by `.name` rather than `instanceof` because cross-package bundling
  // can produce duplicate class instances where `instanceof` returns false.
  // `TrustGateError` は `@qwen-code/qwen-code-core/config` で定義されている。パッケージをまたぐバンドルで
  // クラスが重複し `instanceof` が false を返すことがあるため、`instanceof` ではなく `.name` で照合する。
  if (err.name === 'TrustGateError') return 'auth_env_error';
  if (MODEL_CONFIG_ERROR_NAMES.has(err.name)) return 'auth_env_error';
  const code = (err as { code?: unknown }).code;
  if (typeof code === 'string' && FS_MISSING_CODES.has(code)) {
    return 'missing_file';
  }
  return undefined;
}
