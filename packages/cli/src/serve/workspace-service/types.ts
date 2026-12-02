/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Type definitions for the DaemonWorkspaceService layer.
 *
 * The facade exposes workspace-scoped status queries plus the
 * tool-toggle / init / MCP-restart mutations. Each method takes a
 * `WorkspaceRequestContext` as its first parameter so audit,
 * client-identity, and route metadata flow naturally without threading
 * individual fields.
 *
 * 日本語
 * DaemonWorkspaceService 層の型定義。
 *
 * このファサード（facade）は、ワークスペース単位のステータス照会と、
 * ツールの有効/無効切り替え・init・MCP 再起動といった変更操作を公開する。
 * 各メソッドは第 1 引数に `WorkspaceRequestContext` を受け取るため、監査（audit）、
 * クライアント識別情報、ルートのメタデータを個別のフィールドとして引き回さなくても
 * 自然に受け渡せる。
 *
 * 【補足】このファイルの役割: qwen serve デーモンの「ワークスペース操作」の窓口となる
 * インターフェース `DaemonWorkspaceService` と、その生成に必要な依存
 * `DaemonWorkspaceServiceDeps`、結果型・エラークラスを定義する。
 * 実装は同じディレクトリの index.ts（createDaemonWorkspaceService）。
 * HTTP ルート（packages/cli/src/serve/routes/*.ts、server.ts）はブリッジ（ACP 子プロセスとの
 * 通信層）を直接触らず、このインターフェース経由でワークスペース操作を行う。
 * 依存は run-qwen-serve.ts でワークスペースランタイムごとに組み立てられる。
 */

import type {
  ServeWorkspaceMcpStatus,
  ServeWorkspaceSkillsStatus,
  ServeWorkspaceSkillsRefreshResult,
  ServeWorkspaceProvidersStatus,
  ServeWorkspaceExtensionsStatus,
  ServeWorkspaceHooksStatus,
  ServeWorkspaceEnvStatus,
  ServeWorkspacePreflightStatus,
  DaemonStatusProvider,
} from '@qwen-code/acp-bridge';
import type { SkillToggleBlock } from '../../config/skill-settings.js';
import type { WorkspaceTrustStatus } from '../../config/trustedFolders.js';
import type {
  PermissionRuleType,
  PermissionSettingsScope,
  QwenPermissionSettings,
} from '../../config/permission-settings.js';
import type {
  SettingScope,
  EnvReloadResult,
  LoadedSettings,
} from '../../config/settings.js';
import type { WorkspaceVoiceStatus } from '../../services/voice-service.js';
import type { VoiceMode } from '../../services/voice-settings.js';
import type { WorkspaceProvidersStatusProvider } from '../workspace-providers-status.js';
import type { WorkspaceSkillsStatusProvider } from '../workspace-skills-status.js';
import type { ServeModelProviderRuntimeSyncResult } from '../types.js';
import type {
  WorkspaceSkillInstallOptions,
  WorkspaceSkillInstallRequest,
  WorkspaceSkillMutationResult,
  WorkspaceSkillScope,
} from '../workspace-skill-management.js';

// 【補足】`export type { ... } from` は型だけを再エクスポートする構文（実行時には消える）。
// 利用側が workspace-skill-management.ts を直接 import しなくて済むようにしている。
export type {
  WorkspaceSkillInstallOptions,
  WorkspaceSkillInstallRequest,
  WorkspaceSkillMutationResult,
  WorkspaceSkillScope,
} from '../workspace-skill-management.js';

// ---------------------------------------------------------------------------
// WorkspaceRequestContext
// ---------------------------------------------------------------------------
// （日本語: リクエストコンテキストの定義）

/**
 * Per-request context threaded to all facade methods. Carries optional
 * fields the workspace layer needs for audit correlation and
 * client-identity gating.
 *
 * `originatorClientId` is optional because status reads work without a
 * registered client (e.g. stateless GET routes that don't carry the
 * header). `sessionId` is optional for audit correlation on
 * workspace-scoped routes that have no session context.
 *
 * 日本語
 * すべてのファサードメソッドに渡されるリクエスト単位のコンテキスト。
 * ワークスペース層が監査の突き合わせやクライアント識別による制御に必要とする
 * 任意フィールドを運ぶ。
 *
 * `originatorClientId` が任意なのは、登録済みクライアントが無くてもステータス読み取りは
 * 動作するため（例: ヘッダーを持たないステートレスな GET ルート）。`sessionId` が任意なのは、
 * セッション文脈を持たないワークスペース単位のルートでも監査の突き合わせをするため。
 */
export interface WorkspaceRequestContext {
  /** Daemon-stamped client identity (from X-Qwen-Client-Id header). （デーモンが付与したクライアント識別子。X-Qwen-Client-Id ヘッダー由来） */
  originatorClientId?: string;
  /** ACP session id for cross-correlating audit + session events. （監査とセッションイベントを突き合わせるための ACP セッション ID） */
  sessionId?: string;
  /** Route name like 'GET /workspace/mcp' for audit. （監査用のルート名。例: 'GET /workspace/mcp'） */
  route: string;
  /** Absolute path to the workspace root — trust boundary. （ワークスペースルートの絶対パス。信頼境界（trust boundary）になる） */
  workspaceCwd: string;
}

// ---------------------------------------------------------------------------
// DaemonWorkspaceService (facade)
// ---------------------------------------------------------------------------
// （日本語: DaemonWorkspaceService ファサードの定義）

/**
 * Callback shape for querying workspace status from the ACP child.
 * Used by the facade to delegate child-dependent status queries
 * without taking a direct reference to the bridge (avoiding circular
 * dependency).
 *
 * 日本語
 * ACP 子プロセスにワークスペースのステータスを問い合わせるコールバックの型。
 * ファサードはこれを使い、ブリッジへの直接参照を持たずに（循環依存を避けて）
 * 子プロセス依存のステータス照会を委譲する。
 * 【補足】`idle` は子プロセスがまだ起動していない（アイドル）ときに返す代替値を作る関数。
 * `<T>(...) => Promise<T>` はジェネリックな関数型で、呼び出しごとに戻り値の型 T が決まる。
 */
export type QueryWorkspaceStatusFn = <T>(
  method: string,
  idle: () => T,
) => Promise<T>;

/**
 * Callback shape for invoking workspace-level mutation commands
 * through the ACP child. Analogous to `QueryWorkspaceStatusFn` but
 * for state-changing operations (e.g. restart MCP server, toggle tool).
 *
 * 日本語
 * ACP 子プロセス経由でワークスペース単位の変更コマンドを呼び出すコールバックの型。
 * `QueryWorkspaceStatusFn` と同様だが、状態を変更する操作
 * （例: MCP サーバーの再起動、ツールの切り替え）用。
 */
export type InvokeWorkspaceCommandFn = <T>(
  method: string,
  params?: Record<string, unknown>,
  opts?: { timeoutMs?: number },
) => Promise<T>;

// 【補足】指定セッション（省略時は全アクティブセッション）の拡張機能・スキルを再読み込みさせ、
// 成功数/失敗数を返すコールバックの型。
export type RefreshExtensionsForAllSessionsFn = (
  sessionIds?: readonly string[],
) => Promise<{
  refreshed: number;
  failed: number;
}>;

/**
 * The unified facade for workspace-scoped daemon operations. Routes
 * delegate here instead of reaching into the bridge for workspace
 * concerns.
 *
 * 日本語
 * ワークスペース単位のデーモン操作をまとめた統一ファサード。ルートはワークスペース関連の
 * 処理についてブリッジに直接手を伸ばさず、ここに委譲する。
 * 【補足】実装は index.ts の createDaemonWorkspaceService()。Java のサービス層インターフェースに相当し、
 * すべてのメソッドが Promise を返す非同期 API になっている。
 */
export interface DaemonWorkspaceService {
  // -- Workspace status (delegated to ACP child via callbacks) --
  // （日本語: ワークスペースのステータス照会。コールバック経由で ACP 子プロセスに委譲する）

  /** MCP server status for the bound workspace. （紐付いたワークスペースの MCP サーバーのステータス） */
  getWorkspaceMcpStatus(
    ctx: WorkspaceRequestContext,
  ): Promise<ServeWorkspaceMcpStatus>;

  /** Skill status for the bound workspace. （紐付いたワークスペースのスキルのステータス。【補足】保持済みスナップショットがあれば即返して裏で再取得し、無ければ ACP 子プロセス → デーモンローカル列挙の順に取得する） */
  getWorkspaceSkillsStatus(
    ctx: WorkspaceRequestContext,
    /**
     * Await a new observation, bypassing the warm snapshot path and read
     * throttling. A retained observation may still answer if both fresh
     * sources fail.
     *
     * 日本語
     * ウォームなスナップショット経路と読み取りスロットルを迂回し、新しい観測結果を待つ。
     * 新しい取得元が両方とも失敗した場合は、保持していた過去の観測結果で応答することもある。
     */
    opts?: { requireFresh?: boolean },
  ): Promise<ServeWorkspaceSkillsStatus>;

  /** Live runtime Skills catalog without daemon-local fallback. （デーモンローカルへのフォールバックなしの、ライブなランタイム（子プロセス）のスキルカタログ） */
  getWorkspaceSkillsRuntimeStatus(
    ctx: WorkspaceRequestContext,
  ): Promise<ServeWorkspaceSkillsStatus>;

  /** Daemon-local Skills inventory without starting or querying ACP. （ACP を起動も照会もしない、デーモンローカルなスキル一覧） */
  getWorkspaceSkillsConfigStatus(
    ctx: WorkspaceRequestContext,
  ): Promise<ServeWorkspaceSkillsStatus>;

  /** Model-provider status for the bound workspace. （紐付いたワークスペースのモデルプロバイダーのステータス） */
  getWorkspaceProvidersStatus(
    ctx: WorkspaceRequestContext,
  ): Promise<ServeWorkspaceProvidersStatus>;

  /** Environment snapshot for the bound workspace. （紐付いたワークスペースの環境情報のスナップショット） */
  getWorkspaceEnvStatus(
    ctx: WorkspaceRequestContext,
  ): Promise<ServeWorkspaceEnvStatus>;

  /** Preflight diagnostics for the bound workspace. （紐付いたワークスペースの事前診断（preflight）結果） */
  getWorkspacePreflightStatus(
    ctx: WorkspaceRequestContext,
  ): Promise<ServeWorkspacePreflightStatus>;

  /** Hook configuration status for the bound workspace. （紐付いたワークスペースのフック設定のステータス） */
  getWorkspaceHooksStatus(
    ctx: WorkspaceRequestContext,
  ): Promise<ServeWorkspaceHooksStatus>;

  /**
   * Record the user's decision on the workspace's pending project hooks.
   * Daemon-local: works without a live ACP child (the decision is needed on
   * a cold, possibly untrusted workspace), writes the same hash-bound
   * record the TUI dialog writes, and never grants folder trust.
   *
   * `expectedHash` is the hash the approving client rendered; when present
   * the decision binds to that exact block and a block that changed since
   * the render stays pending instead of being persisted unseen.
   *
   * 日本語
   * ワークスペースの承認待ちプロジェクトフック（project hooks）に対するユーザーの判断を記録する。
   * デーモンローカルで動作し、ライブな ACP 子プロセスが無くても使える（この判断は、
   * まだ起動していない、場合によっては未信頼のワークスペースで必要になるため）。
   * TUI のダイアログが書くのと同じ、ハッシュに紐付いた記録を書き込み、フォルダの信頼は決して付与しない。
   *
   * `expectedHash` は承認するクライアントが表示したフック定義のハッシュ。指定された場合、
   * 判断はその正確なブロックに紐付き、表示後に変更されたブロックは、利用者が見ていない
   * まま永続化されるのではなく承認待ちのまま残る。
   */
  approveProjectHooks(
    ctx: WorkspaceRequestContext,
    decision: 'approve' | 'reject',
    expectedHash?: string,
  ): Promise<{ decision: 'approve' | 'reject'; reloaded: boolean }>;

  /** Installed extension status for the bound workspace. （紐付いたワークスペースのインストール済み拡張機能のステータス） */
  getWorkspaceExtensionsStatus(
    ctx: WorkspaceRequestContext,
  ): Promise<ServeWorkspaceExtensionsStatus>;

  /** Trust status for the bound workspace. （紐付いたワークスペースの信頼状態） */
  getWorkspaceTrustStatus(
    ctx: WorkspaceRequestContext,
  ): Promise<WorkspaceTrustStatus>;

  /** Permission settings for the bound workspace. （紐付いたワークスペースの権限設定） */
  getWorkspacePermissionsStatus(
    ctx: WorkspaceRequestContext,
  ): Promise<QwenPermissionSettings>;

  /** Start the ACP child/channel without creating a user-visible session. （利用者に見えるセッションを作らずに ACP 子プロセス/チャネルを起動する（プリヒート）） */
  preheatAcpChild(
    ctx: WorkspaceRequestContext,
    opts?: { timeoutMs?: number },
  ): Promise<WorkspaceAcpPreheatResult>;

  /** Current ACP child/channel liveness for the bound workspace. （紐付いたワークスペースの ACP 子プロセス/チャネルが現在生きているか） */
  getWorkspaceAcpStatus(
    ctx: WorkspaceRequestContext,
  ): Promise<WorkspaceAcpStatusResult>;

  /** Voice settings and selectable transcription models for the workspace. （ワークスペースの音声設定と、選択可能な文字起こしモデル） */
  getWorkspaceVoiceStatus(
    ctx: WorkspaceRequestContext,
  ): Promise<WorkspaceVoiceStatus>;

  // -- Workspace mutations --
  // （日本語: ワークスペースへの変更操作）

  /** Request that the local operator change workspace trust. （ローカルのオペレーターにワークスペースの信頼状態の変更を依頼する） */
  requestWorkspaceTrustChange(
    ctx: WorkspaceRequestContext,
    request: WorkspaceTrustChangeRequest,
  ): Promise<WorkspaceTrustChangeResult>;

  /**
   * Record the bound workspace as trusted in the local trusted-folders file.
   *
   * `requestWorkspaceTrustChange` only publishes an operator prompt; this
   * writes the decision. The path is always the bound workspace, never
   * caller-supplied, and the route reaching it sits behind the strict
   * mutation gate, so the caller already holds operator authority.
   *
   * 日本語
   * 紐付いたワークスペースを、ローカルの信頼済みフォルダファイル（trusted-folders）に信頼済みとして記録する。
   *
   * `requestWorkspaceTrustChange` はオペレーターへの確認依頼を発行するだけだが、こちらは判断を書き込む。
   * パスは常に紐付いたワークスペースであって呼び出し元が指定することはなく、ここに到達するルートは
   * 厳格な変更ゲート（strict mutation gate）の後ろにあるため、呼び出し元は既にオペレーター権限を持っている。
   */
  grantWorkspaceTrust(
    ctx: WorkspaceRequestContext,
  ): Promise<WorkspaceTrustStatus>;

  /** Replace one permission rule list. （権限ルールのリストを 1 つ丸ごと置き換える） */
  setWorkspacePermissionRules(
    ctx: WorkspaceRequestContext,
    request: WorkspacePermissionRulesUpdate,
  ): Promise<QwenPermissionSettings>;

  /** Persist workspace voice settings. （ワークスペースの音声設定を永続化する） */
  setWorkspaceVoiceSettings(
    ctx: WorkspaceRequestContext,
    request: WorkspaceVoiceSettingsUpdate,
  ): Promise<WorkspaceVoiceStatus>;

  /** Toggle a tool enabled/disabled in workspace settings. （ワークスペース設定でツールの有効/無効を切り替える） */
  setWorkspaceToolEnabled(
    ctx: WorkspaceRequestContext,
    toolName: string,
    enabled: boolean,
  ): Promise<{ toolName: string; enabled: boolean }>;

  /** Toggle a skill in the workspace skill settings. （ワークスペースのスキル設定で 1 つのスキルを切り替える） */
  setWorkspaceSkillEnabled(
    ctx: WorkspaceRequestContext,
    skillName: string,
    enabled: boolean,
    opts?: { refreshRuntime?: boolean },
  ): Promise<WorkspaceSkillToggleResult>;

  /** Toggle multiple skills with one settings write and one session refresh. （1 回の設定書き込みと 1 回のセッション再読み込みで複数スキルを切り替える） */
  setWorkspaceSkillsEnabled(
    ctx: WorkspaceRequestContext,
    skillNames: readonly string[],
    enabled: boolean,
  ): Promise<WorkspaceSkillBatchToggleResult>;

  /** Install a project- or user-level Skill from a bounded package. （サイズ等に上限のあるパッケージから、プロジェクト/ユーザーレベルのスキルをインストールする） */
  installWorkspaceSkill(
    ctx: WorkspaceRequestContext,
    request: WorkspaceSkillInstallRequest,
    opts?: WorkspaceSkillInstallOptions & { refreshRuntime?: boolean },
  ): Promise<WorkspaceSkillMutationResult>;

  /** Delete a managed project- or user-level Skill. （管理下にあるプロジェクト/ユーザーレベルのスキルを削除する） */
  deleteWorkspaceSkill(
    ctx: WorkspaceRequestContext,
    skillName: string,
    scope: WorkspaceSkillScope,
    opts?: { refreshRuntime?: boolean },
  ): Promise<WorkspaceSkillMutationResult>;

  /** Scaffold (init) a QWEN.md file in the workspace. （ワークスペースに QWEN.md の雛形を作成（init）する） */
  initWorkspace(
    ctx: WorkspaceRequestContext,
    opts: { force?: boolean },
  ): Promise<{ path: string; action: 'created' | 'overwrote' | 'noop' }>;

  /** Restart a configured MCP server. （設定済みの MCP サーバーを再起動する） */
  restartMcpServer(
    ctx: WorkspaceRequestContext,
    serverName: string,
    opts?: { entryIndex?: number },
  ): Promise<RestartMcpServerResult>;

  /** Reload all settings (env + model + permissions + tools + memory). （全設定（環境変数・モデル・権限・ツール・メモリ）を再読み込みする） */
  reload(ctx: WorkspaceRequestContext): Promise<ReloadResponse>;

  /** Reload only the runtime model-provider registry and spawn environment. （ランタイムのモデルプロバイダー登録と、子プロセス起動用の環境だけを再読み込みする） */
  reloadModelProviders(
    ctx: WorkspaceRequestContext,
    options?: { subscriptionSignedOut?: boolean },
  ): Promise<ServeModelProviderRuntimeSyncResult>;

  /** Drop cached skill status so extension skill changes are re-enumerated. （キャッシュ済みのスキル状態を破棄し、拡張機能スキルの変更が再列挙されるようにする） */
  invalidateWorkspaceSkillsStatus(): void;

  // 【補足】スキルの再検出を各セッションに反映させ、結果（再読み込みできたセッション数など）を返す。
  refreshWorkspaceSkills(
    ctx: WorkspaceRequestContext,
    sessionIds?: readonly string[],
  ): Promise<ServeWorkspaceSkillsRefreshResult>;

  /** Refresh selected sessions, or all active sessions when omitted. （指定セッション、省略時は全アクティブセッションを再読み込みする） */
  refreshExtensionsForAllSessions(sessionIds?: readonly string[]): Promise<{
    refreshed: number;
    failed: number;
  }>;
}

// -- Result types for workspace mutations --
// （日本語: ワークスペース変更操作の結果型）

export type { EnvReloadResult };

// 【補足】reload() の結果。環境変数の再読み込み結果、変更されたキー、再読み込みした/
// スキップしたセッション、子プロセスの再読み込み成否などを持つ。
export interface ReloadResponse {
  env: EnvReloadResult;
  changedKeys: string[];
  sessionsRefreshed?: string[];
  sessionsSkipped?: string[];
  childReloaded: boolean;
  childError?: string;
  runtimeEnvironmentApplied?: boolean;
}

// 【補足】preheatAcpChild() の結果。ready=起動できたか、channelLive=チャネルが生きているか、
// durationMs=所要時間、失敗時は reason（タイムアウト/エラー）と error メッセージ。
export interface WorkspaceAcpPreheatResult {
  ready: boolean;
  channelLive: boolean;
  durationMs: number;
  reason?: 'timeout' | 'error';
  error?: string;
}

export interface WorkspaceAcpStatusResult {
  channelLive: boolean;
}

export type WorkspaceTrustDesiredState = 'trusted' | 'untrusted';

export interface WorkspaceTrustChangeRequest {
  desiredState: WorkspaceTrustDesiredState;
  reason?: string;
}

// 【補足】信頼状態変更依頼の結果。`requiresOperatorAction: true` はリテラル型で、
// 値が常に true であることを型で保証する（依頼は受理されるだけで、実際の変更はオペレーター操作が必要）。
export interface WorkspaceTrustChangeResult {
  accepted: boolean;
  desiredState: WorkspaceTrustDesiredState;
  requiresOperatorAction: true;
}

// 【補足】設定ファイルへの 1 件の書き込み（スコープ・ドット区切りキー・値）。
export interface WorkspaceSettingsWrite {
  scope: SettingScope;
  key: string;
  value: unknown;
}

// 【補足】書き込みの配列そのものか、読み込んだ現在の設定から書き込みを計算する関数のどちらか。
// 後者は「最新の設定を読んでから差分を決める」必要がある場合に使う。
export type WorkspaceSettingsWrites =
  | WorkspaceSettingsWrite[]
  | ((settings: LoadedSettings) => WorkspaceSettingsWrite[]);

// 【補足】複数の設定書き込みの途中で失敗したことを表すエラー。committedWrites に
// 既に書き込み済みの分を保持し、呼び出し元が部分的な反映を扱えるようにする。
// `override` は親クラス（Error）の cause を上書きすることを明示する修飾子（Java の @Override に近い）。
export class WorkspaceSettingsPartialPersistError extends Error {
  readonly committedWrites: WorkspaceSettingsWrite[];
  override readonly cause: unknown;

  constructor(
    message: string,
    committedWrites: WorkspaceSettingsWrite[],
    cause: unknown,
  ) {
    super(message);
    this.name = 'WorkspaceSettingsPartialPersistError';
    this.committedWrites = committedWrites;
    this.cause = cause;
  }
}

export interface WorkspacePermissionRulesUpdate {
  scope: PermissionSettingsScope;
  ruleType: PermissionRuleType;
  rules: string[];
}

// 【補足】有効な権限ルールを更新するにはライブな ACP セッションが必要なのに、存在しない場合のエラー。
export class WorkspacePermissionRulesSessionRequiredError extends Error {
  constructor() {
    super(
      'setWorkspacePermissionRules requires a live ACP session to update active permission rules',
    );
    this.name = 'WorkspacePermissionRulesSessionRequiredError';
  }
}

/**
 * A trust grant wrote its rule but the decision did not change: an
 * equal-depth DO_NOT_TRUST rule under an alias spelling of the same
 * directory, a settings error, or an IDE distrust of the daemon's own cwd
 * wins over the new entry. The write is durably recorded; the failure is
 * about the grant not taking effect, not about persistence.
 *
 * 日本語
 * 信頼付与のルールは書き込まれたが、判定結果が変わらなかったことを表すエラー。
 * 同じディレクトリを別表記（エイリアス）で指した同じ深さの DO_NOT_TRUST ルール、設定エラー、
 * またはデーモン自身の cwd に対する IDE からの不信任が、新しいエントリより優先されるケース。
 * 書き込み自体は永続的に記録されている。失敗しているのは「付与が効かなかった」ことであって、
 * 永続化ではない。
 */
export class WorkspaceTrustGrantIneffectiveError extends Error {
  constructor(state: string, source: string) {
    super(
      `Workspace trust grant did not take effect (state: ${state}, source: ${source}). ` +
        'Check the workspace trust status and trust policy before retrying.',
    );
    this.name = 'WorkspaceTrustGrantIneffectiveError';
  }
}

// 【補足】承認待ちのプロジェクトフックが無いのに approveProjectHooks が呼ばれた場合のエラー。
export class WorkspaceProjectHooksNotPendingError extends Error {
  constructor() {
    super('No project hooks await approval in this workspace.');
    this.name = 'WorkspaceProjectHooksNotPendingError';
  }
}

/**
 * The decision named the hash of a block that no longer matches the
 * workspace file: the hooks changed since the client rendered them, so the
 * decision must not be persisted against a block the user never saw. The
 * client re-renders and asks again.
 *
 * 日本語
 * 判断が指定したハッシュのブロックが、ワークスペースのファイルともう一致しない場合のエラー。
 * クライアントが表示した後にフックが変更されたので、利用者が見ていないブロックに対して
 * 判断を永続化してはならない。クライアントは再表示して改めて確認を求める。
 */
export class WorkspaceProjectHooksChangedError extends Error {
  constructor() {
    super(
      'The project hooks changed since they were shown for review; ' +
        'review the current block and decide again.',
    );
    this.name = 'WorkspaceProjectHooksChangedError';
  }
}

export interface WorkspaceVoiceSettingsUpdate {
  enabled?: boolean;
  mode?: VoiceMode;
  language?: string;
  voiceModel?: string;
}

// 【補足】スキル切り替えが実行中セッションへどう反映されたか（設定箇所は index.ts の
// setWorkspaceSkillEnabled / setWorkspaceSkillsEnabled）:
// - applied: チャネルが生きており、セッションへの再読み込みが成功した（または変更なし）
// - deferred: チャネルが無い、または再読み込み中にセッション/チャネルが消えた。次回起動時に反映される【推測】
// - reconciling: 変更はあったが refreshRuntime=false のため、ここではセッションへ反映していない
//   （反映は呼び出し元が別途行う【推測】）
// - partial: 再読み込みで一部のセッションが失敗した、または想定外のエラーが起きた
export type WorkspaceSkillToggleActivation =
  | 'applied'
  | 'deferred'
  | 'reconciling'
  | 'partial';

// 【補足】単一スキル切り替えの結果。changed は設定ファイルが実際に変わったか、
// sessionsRefreshed/sessionsFailed はセッション再読み込みの成功数/失敗数。
export interface WorkspaceSkillToggleResult {
  skillName: string;
  enabled: boolean;
  changed: boolean;
  /**
   * The settings entry that forbids the toggle from taking effect, when the
   * write was refused for one. A client that flips its row optimistically
   * must read this or it shows an enable the config still denies.
   *
   * 日本語
   * 書き込みが拒否された場合に、その切り替えの反映を妨げている設定エントリ。
   * 行の表示を楽観的に（応答を待たずに）切り替えるクライアントは、これを読まないと
   * 設定上はまだ拒否されている「有効」を表示してしまう。
   */
  block?: SkillToggleBlock;
  activation: WorkspaceSkillToggleActivation;
  sessionsRefreshed: number;
  sessionsFailed: number;
}

// 【補足】スキル切り替え系のエラー本文（一括切り替え結果の errors 要素、および
// mapWorkspaceSkillToggleError による 404 応答本文）。現状のエラーコードは skill_not_found のみ。
export type WorkspaceSkillToggleErrorCode = 'skill_not_found';

export interface WorkspaceSkillToggleError {
  skillName: string;
  code: WorkspaceSkillToggleErrorCode;
  error: string;
}

export interface WorkspaceSkillBatchToggleItem {
  skillName: string;
  enabled: boolean;
  changed: boolean;
}

// 【補足】setWorkspaceSkillsEnabled() の結果。スキルごとの結果（results）と、
// 見つからなかったスキル等のエラー（errors）を分けて返す（一部失敗しても全体は成功応答）。
export interface WorkspaceSkillBatchToggleResult {
  enabled: boolean;
  activation: WorkspaceSkillToggleActivation;
  sessionsRefreshed: number;
  sessionsFailed: number;
  results: WorkspaceSkillBatchToggleItem[];
  errors: WorkspaceSkillToggleError[];
}

// 【補足】persistDisabledSkills（依存として注入される設定書き込み関数）の結果。
// disabled は書き込み後の無効スキル一覧、settingsChanges は実際に変更した設定キーと値
// （値 undefined はキーの削除）。後続で変更イベントの発行やランタイム反映に使われる。
export interface PersistDisabledSkillResult {
  changed: boolean;
  disabled: string[];
  /** Set with `changed: false` when a standing entry refused the write. （既存の設定エントリが書き込みを拒否したとき、`changed: false` と共に設定される） */
  block?: SkillToggleBlock;
  settingsChanges?: Array<{
    key: 'skills.disabled' | 'skills.enabled';
    value: string[] | undefined;
  }>;
}

export interface PersistDisabledSkillsBatchOutcome {
  skillName: string;
  changed: boolean;
}

export interface PersistDisabledSkillsBatchResult {
  outcomes: PersistDisabledSkillsBatchOutcome[];
  settingsChanges: Array<{
    key: 'skills.disabled' | 'skills.enabled';
    value: string[] | undefined;
  }>;
}

// 【補足】ユーザーレベルのスキル有効化の永続化結果。skills.defaultDisabled キーも扱う点が上と異なる。
export interface PersistUserSkillsActivationResult {
  outcomes: PersistDisabledSkillsBatchOutcome[];
  settingsChanges: Array<{
    key: 'skills.disabled' | 'skills.defaultDisabled' | 'skills.enabled';
    value: string[] | undefined;
  }>;
}

export class WorkspaceSkillNotFoundError extends Error {
  constructor(readonly skillName: string) {
    super(`Skill not found: ${skillName}`);
    this.name = 'WorkspaceSkillNotFoundError';
  }
}

// 【補足】例外がスキル未発見（WorkspaceSkillNotFoundError）なら、エラー応答本文
// { skillName, code: 'skill_not_found', error } に変換する。それ以外は undefined を返す。
// packages/cli/src/serve/server/error-response.ts で使われ、変換できた場合は HTTP 404 として返し、
// undefined なら他のエラー種別の判定へ進む。
export function mapWorkspaceSkillToggleError(
  error: unknown,
): WorkspaceSkillToggleError | undefined {
  if (error instanceof WorkspaceSkillNotFoundError) {
    return {
      skillName: error.skillName,
      code: 'skill_not_found',
      error: error.message,
    };
  }
  return undefined;
}

/** Discriminated union for MCP server restart outcomes. （MCP サーバー再起動の結果を表す判別可能なユニオン型） */
// 【補足】3 つの形のいずれか: (1) 再起動成功、(2) スキップ（実行中・無効・予算超過・要認証）、
// (3) 同名サーバーに複数エントリがある場合のエントリごとの結果。`restarted` や `entries` の
// 有無で判別する（`'entries' in result` などで型が絞り込まれる）。
export type RestartMcpServerResult =
  | { serverName: string; restarted: true; durationMs: number }
  | {
      serverName: string;
      restarted: false;
      skipped: true;
      reason:
        | 'in_flight'
        | 'disabled'
        | 'budget_would_exceed'
        | 'authentication_required';
    }
  | {
      serverName: string;
      entries: Array<{
        entryIndex: number;
        restarted: boolean;
        durationMs?: number;
        reason?: string;
      }>;
    };

// ---------------------------------------------------------------------------
// DaemonWorkspaceServiceDeps
// ---------------------------------------------------------------------------
// （日本語: DaemonWorkspaceService の依存の定義）

/**
 * Construction-time dependencies for `DaemonWorkspaceService`.
 *
 * Uses callback functions for bridge interactions (not the bridge type
 * directly) to avoid circular dependencies between the workspace
 * service and the bridge.
 *
 * 日本語
 * `DaemonWorkspaceService` の生成時に渡す依存。
 *
 * ワークスペースサービスとブリッジの間の循環依存を避けるため、ブリッジとのやり取りには
 * ブリッジの型を直接使わず、コールバック関数を使う。
 * 【補足】DI コンテナを使わない「手動の依存性注入（コンストラクタインジェクション）」に相当する。
 * 実際の値は packages/cli/src/serve/run-qwen-serve.ts でワークスペースランタイムごとに組み立てられる。
 * `?` 付きのプロパティは任意で、無い場合は実装側でフォールバック動作をする。
 */
export interface DaemonWorkspaceServiceDeps {
  /** Canonical absolute path of the bound workspace. （紐付いたワークスペースの正規化済み絶対パス） */
  boundWorkspace: string;

  /** Trust captured by this immutable workspace runtime generation. （この不変なワークスペースランタイム世代が取り込んだ信頼状態） */
  isWorkspaceTrusted: () => boolean;

  /** Rejects work after this runtime generation starts draining. （このランタイム世代が終了処理（draining）に入った後の作業を拒否する（例外を投げる）） */
  assertGenerationOpen?: () => void;

  /** Context filename (e.g. 'QWEN.md') from workspace settings. （ワークスペース設定から得たコンテキストファイル名（例: 'QWEN.md'）） */
  contextFilename: string;

  /**
   * Daemon-host status provider for env + preflight cells.
   * When present, `getWorkspaceEnvStatus` returns daemon-local process state
   * without querying ACP. When absent, falls back to idle placeholders.
   *
   * 日本語
   * env と preflight の項目を提供する、デーモンホスト側のステータスプロバイダー。
   * 指定されていれば `getWorkspaceEnvStatus` は ACP に問い合わせずにデーモンローカルの
   * プロセス状態を返す。無ければアイドル時のプレースホルダーにフォールバックする。
   */
  statusProvider?: DaemonStatusProvider;

  /**
   * Daemon-local provider catalog/default-model snapshot. When present,
   * `/workspace/providers` is answered from fresh workspace settings/env
   * instead of querying the ACP child.
   *
   * 日本語
   * デーモンローカルなプロバイダーカタログ/既定モデルのスナップショット。指定されていれば
   * `/workspace/providers` は ACP 子プロセスに問い合わせず、最新のワークスペース設定/環境変数から応答する。
   */
  workspaceProvidersStatusProvider?: WorkspaceProvidersStatusProvider;

  /**
   * Daemon-local skill enumeration. Used as a fallback for
   * `/workspace/skills` when the ACP child cannot answer (e.g. before the
   * first prompt on a cold daemon whose preheat has not yet — or cannot —
   * bring the child up), so skill-backed slash commands autocomplete without
   * waiting on the child. The live child stays authoritative when present.
   *
   * 日本語
   * デーモンローカルなスキル列挙。ACP 子プロセスが応答できないとき（例: 起動直後のデーモンで、
   * プリヒートがまだ子プロセスを立ち上げていない、または立ち上げられない状態での最初のプロンプト前）に
   * `/workspace/skills` のフォールバックとして使う。これにより、スキル由来のスラッシュコマンドが
   * 子プロセスを待たずに補完候補に出る。ライブな子プロセスがあればそちらが正とされる。
   * 【補足】実体は packages/cli/src/serve/workspace-skills-status.ts の createWorkspaceSkillsStatusProvider()。
   */
  workspaceSkillsStatusProvider?: WorkspaceSkillsStatusProvider;

  /**
   * Returns whether the workspace-control ACP channel (Legacy on a paired
   * Bridge) is currently live. Used for preheat results, post-mutation
   * refreshes and the `acpChannelLive` fields without an ACP round-trip.
   *
   * 日本語
   * ワークスペース制御用の ACP チャネル（ペアになったブリッジでは Legacy 側）が現在生きているかを返す。
   * プリヒート結果、変更操作後の再読み込み、`acpChannelLive` フィールドの算出に、
   * ACP との往復通信なしで使う。
   */
  isChannelLive?: () => boolean;

  /** Persist tool enable/disable to workspace settings file. （ツールの有効/無効をワークスペース設定ファイルに永続化する） */
  persistDisabledTools: (
    workspace: string,
    toolName: string,
    enabled: boolean,
    assertGenerationOpen?: () => void,
  ) => Promise<void>;

  /** Persist a skill enable/disable change to workspace settings. （スキルの有効/無効の変更をワークスペース設定に永続化する） */
  persistDisabledSkills: (
    workspace: string,
    skillName: string,
    enabled: boolean,
    assertGenerationOpen?: () => void,
  ) => Promise<PersistDisabledSkillResult>;

  /** Persist multiple skill changes under one settings lock. （1 回の設定ロックの中で複数スキルの変更を永続化する） */
  persistDisabledSkillsBatch: (
    workspace: string,
    skillNames: readonly string[],
    enabled: boolean,
    assertGenerationOpen?: () => void,
  ) => Promise<PersistDisabledSkillsBatchResult>;

  // 【補足】任意の設定キーを 1 件書き込む / 複数件まとめて書き込む関数。index.ts では
  // setWorkspaceVoiceSettings（音声設定）が使う（権限ルールの更新は ACP 経由なのでこれを使わない）。
  persistSetting?: (
    workspace: string,
    scope: SettingScope,
    key: string,
    value: unknown,
    assertGenerationOpen?: () => void,
  ) => Promise<void | LoadedSettings>;

  persistSettings?: (
    workspace: string,
    writes: WorkspaceSettingsWrite[],
    assertGenerationOpen?: () => void,
  ) => Promise<void>;

  /** Runtime-local environment used by workspace Voice operations. （ワークスペースの音声操作で使う、ランタイムローカルな環境変数） */
  voiceEnv?: Readonly<Record<string, string | undefined>>;

  /** Runtime-local environment used to authenticate GitHub Skill installs. （GitHub からのスキルインストールの認証（GH_TOKEN/GITHUB_TOKEN）に使う、ランタイムローカルな環境変数） */
  skillInstallEnv?: Readonly<Record<string, string | undefined>>;

  /** Force Voice settings writes into this scope for workspace-qualified ACP. （ワークスペース修飾付き ACP の場合に、音声設定の書き込み先をこのスコープに強制する） */
  voiceSettingsScope?: SettingScope;

  /** Reload daemon-side process.env from .env / settings.env. （デーモン側の process.env を .env / settings.env から再読み込みする） */
  reloadDaemonEnv?: (
    workspace: string,
    assertGenerationOpen?: () => void,
  ) => Promise<
    EnvReloadResult & {
      runtimeEnvironmentApplied?: boolean;
    }
  >;

  /** Refresh the runtime-local spawn environment for provider mutations. （プロバイダー変更に合わせて、ランタイムローカルな子プロセス起動用環境を更新する） */
  reloadModelProvidersDaemonEnv?: (
    workspace: string,
    assertGenerationOpen?: () => void,
  ) => Promise<
    EnvReloadResult & {
      runtimeEnvironmentApplied?: boolean;
    }
  >;

  /** Eagerly start the ACP child/channel without creating a session. （セッションを作らずに ACP 子プロセス/チャネルを先行起動する） */
  preheatAcpChild?: () => Promise<void>;

  /**
   * Query workspace status from the ACP child. The bridge owns the
   * child lifecycle; this callback abstracts that dependency.
   *
   * 日本語
   * ACP 子プロセスにワークスペースのステータスを問い合わせる。子プロセスのライフサイクルは
   * ブリッジが管理しており、このコールバックはその依存を抽象化する。
   */
  queryWorkspaceStatus: QueryWorkspaceStatusFn;

  /**
   * Invoke a workspace-level mutation command through the ACP child.
   * For commands like tool-toggle, MCP restart, init-workspace.
   *
   * 日本語
   * ACP 子プロセス経由でワークスペース単位の変更コマンドを呼び出す。
   * ツール切り替え、MCP 再起動、init-workspace などのコマンド用。
   */
  invokeWorkspaceCommand: InvokeWorkspaceCommandFn;

  /**
   * Broadcast an extension refresh to every live session. This must not
   * delegate to `invokeWorkspaceCommand`, which targets only one live channel.
   *
   * 日本語
   * 生きているすべてのセッションに拡張機能の再読み込みを一斉通知する。
   * ライブなチャネル 1 つにしか届かない `invokeWorkspaceCommand` に委譲してはならない。
   */
  refreshExtensionsForAllSessions?: RefreshExtensionsForAllSessionsFn;

  /**
   * Publish a workspace-wide event to all sessions' SSE buses.
   * Used after mutations that affect all connected clients.
   *
   * 日本語
   * ワークスペース全体のイベントを、全セッションの SSE（Server-Sent Events）バスに発行する。
   * 接続中の全クライアントに影響する変更操作の後に使う。
   * 【補足】originatorClientId は操作したクライアントを示し、受信側が自分の操作の反響を識別できる。
   */
  publishWorkspaceEvent: (event: {
    type: string;
    data: unknown;
    originatorClientId?: string;
  }) => void;
}
