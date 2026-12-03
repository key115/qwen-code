/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ReactNode } from 'react';
import type {
  DaemonAgentMutationResult,
  DaemonAuthProviderId,
  DaemonAuthProviderCatalog,
  DaemonAuthProviderInstallRequest,
  DaemonAuthProviderInstallResult,
  DaemonAuthStatusSnapshot,
  DaemonSubscriptionActivation,
  DaemonCapabilities,
  DaemonChannelDelivery,
  DaemonChannelEvent,
  DaemonChannelEventsQuery,
  DaemonChannelEventsSnapshot,
  DaemonChannelMutationResult,
  DaemonChannelPairingApprovalResult,
  DaemonChannelPairingApprovalsSnapshot,
  DaemonChannelPairingRequestsSnapshot,
  DaemonChannelQrLoginStartResult,
  DaemonChannelQrLoginView,
  DaemonChannelPairingRevocationRequest,
  DaemonChannelPairingRevocationResult,
  DaemonChannelsSnapshot,
  DaemonChannelStartupRequest,
  DaemonChannelTypeCatalog,
  DaemonChannelUpsertRequest,
  DaemonClient,
  DaemonCreateAgentRequest,
  DaemonGitCloneJob,
  DaemonWorkspaceGenerationEvent,
  DaemonGeneratedAgentContent,
  DaemonDeviceFlowStartResult,
  DaemonDeviceFlowState,
  ExtensionMutationResponse,
  ExtensionInteractionResponse,
  ExtensionInteractionResponseResult,
  ExtensionOperationStatus,
  ExtensionActiveOperations,
  ExtensionRefreshResponse,
  ExtensionScopeRequest,
  ExtensionInstallRequest,
  ExtensionArchiveInstallRequest,
  ExtensionInstallResponse,
  ExtensionUpdateCheckResponse,
  GoalControlRequest,
  GoalSnapshotV2,
  GoalStateResponse,
  DaemonInitWorkspaceResult,
  DaemonMcpRestartResult,
  DaemonMcpManageAction,
  DaemonMcpManageResult,
  DaemonRuntimeMcpAddRequest,
  DaemonRuntimeMcpAddResult,
  DaemonRuntimeMcpRemoveResult,
  DaemonUpdateAgentRequest,
  DaemonWorkspaceAgentDetail,
  DaemonWorkspaceAgentsStatus,
  DaemonWorkspaceAcpPreheatResult,
  DaemonWorkspaceEnvStatus,
  DaemonWorkspaceExtensionsStatus,
  DaemonWorkspaceExtensionSummaries,
  DaemonExtensionEntry,
  DaemonWorkspaceFile,
  DaemonWorkspaceFileBytes,
  DaemonWorkspaceFileEditRequest,
  DaemonWorkspaceFileEditResult,
  DaemonWorkspaceFileWriteRequest,
  DaemonWorkspaceFileWriteResult,
  DaemonWorkspaceMcpStatus,
  DaemonWorkspaceDirectories,
  DaemonWorkspaceDirectoriesMutation,
  DaemonWorkspaceMcpConfigStatus,
  DaemonMcpConfigMutationResult,
  DaemonMcpConfigScope,
  DaemonWorkspaceRuntimeStatus,
  DaemonWorkspaceMcpInitializeResult,
  DaemonWorkspaceMcpReloadResult,
  DaemonWorkspaceMcpToolsStatus,
  DaemonWorkspaceMcpResourcesStatus,
  DaemonWorkspaceMemoryStatus,
  DaemonWorkspaceCapability,
  DaemonWorkspaceRemovalResult,
  DaemonWorkspaceUpdate,
  DaemonWorkspacePreflightStatus,
  DaemonWorkspaceProvidersStatus,
  DaemonWorkspaceSkillsStatus,
  DaemonSkillToggleResult,
  DaemonSkillInstallRequest,
  DaemonSkillMutationResult,
  DaemonSkillScope,
  DaemonWorkspaceToolsStatus,
  DaemonBrand,
  DaemonWorkspaceSettingsStatus,
  DaemonSettingUpdateResult,
  DaemonModelDeleteRequest,
  DaemonModelDeleteResult,
  DaemonSessionGroup,
  DaemonSessionGroupCatalog,
  DaemonSessionGroupInput,
  DaemonSessionGroupUpdate,
  DaemonSessionListPage,
  DaemonSessionListPageOptions,
  DaemonSessionOrganizationResult,
  DaemonSessionOrganizationUpdate,
  DaemonSessionSummary,
  DaemonSessionExportFormat,
  DaemonSessionExportResult,
  DaemonStatusReport,
  DaemonStatusReportDetail,
  DaemonUsageDashboard,
  DaemonUsageRange,
  DaemonWriteMemoryRequest,
  DaemonWriteMemoryResult,
  DaemonRevisionRequest,
  SetUserLanguageResult,
  DaemonWorkspaceArtifactLibraryResult,
  DaemonWorkspaceArtifactLibraryStreamEvent,
} from '@qwen-code/sdk/daemon';

// 【補足】このファイルの役割: Web Shell の「ワークスペース軸」（DaemonWorkspaceProvider と hooks/ 配下のフック）で
// 共有する型定義をまとめる。主な内容:
//   - リソースフック共通の状態型（DaemonResourceOptions / ResourceState / ResourceResult）
//   - Provider の props とコンテキスト値（DaemonWorkspaceProviderProps / DaemonWorkspaceContextValue）
//   - SDK に定義の無いサーバー専用の型（ファイル stat、スケジュールタスク、Goal、autofix-pr 監視など）
//   - DaemonWorkspaceActions: Provider が提供するデーモン REST 操作の一覧（実装は DaemonWorkspaceProvider.tsx）
// 型の多くは @qwen-code/sdk/daemon（packages/sdk-typescript/src/daemon）から import している。
// 公開は ./index.ts → ../index.ts → client/daemon-react-sdk.ts の順に再エクスポートされる。

// ── Resource Hook Types (shared by workspace hooks) ────────────────
// ── リソースフック用の型（ワークスペース系フックで共有） ──

// 【補足】autoLoad: マウント時などに自動で読み込むか（既定 false）。enabled: false なら一切読み込まない（既定 true）。
export interface DaemonResourceOptions {
  autoLoad?: boolean;
  enabled?: boolean;
}

// 【補足】リソースの状態。`T | undefined` はユニオン型で「T または未取得」を表す（Java の null 許容に相当）。
export interface ResourceState<T> {
  data: T | undefined;
  loading: boolean;
  error: Error | undefined;
}

export interface ResourceResult<T> extends ResourceState<T> {
  reload: () => Promise<T | undefined>;
}

// ── Workspace Provider ──────────────────────────────────────────────
// ── ワークスペース Provider ──

// 【補足】DaemonWorkspaceProvider の props。baseUrl/token はデーモンの接続先と認証トークン、
// workspaceCwd は対象ワークスペースのディレクトリ、autoConnect は自動接続するか。
// `import('...').Type` はインライン import 型で、ファイル先頭に import 文を書かずに型だけ参照する書き方。

export interface DaemonWorkspaceProviderProps {
  baseUrl: string;
  token?: string;
  workspaceCwd?: string;
  autoConnect?: boolean;
  sessionAdapter?: import('../session/session-adapter.js').WebShellSessionAdapter;
  /**
   * Optional pluggable transport forwarded to `DaemonClient`. When
   * omitted the client uses the default REST+SSE transport.
   *
   * 日本語
   * `DaemonClient` にそのまま渡される、差し替え可能なトランスポート（任意）。
   * 省略時、クライアントは既定の REST + SSE（Server-Sent Events）トランスポートを使う。
   */
  transport?: import('@qwen-code/sdk/daemon').DaemonTransport;
  children: ReactNode;
}

// 【補足】Provider の接続状態: 未接続 / 接続中 / 接続済み / エラー。
export type DaemonWorkspaceStatus =
  | 'idle'
  | 'connecting'
  | 'connected'
  | 'error';

// 【補足】useDaemonWorkspace() が返すコンテキスト値。client（DaemonClient）、接続状態、デーモンの機能一覧
// （capabilities）、ブランド設定、そして各種操作をまとめた actions を持つ。
export interface DaemonWorkspaceContextValue {
  client: DaemonClient;
  token?: string;
  baseUrl: string;
  workspaceCwd?: string;
  status: DaemonWorkspaceStatus;
  error?: Error;
  capabilities?: DaemonCapabilities;
  /**
   * Web Shell branding resolved by the daemon from the operator settings scopes
   * (system defaults, user, system). Fetched once per client instance beside
   * capabilities; stays `undefined` while the fetch is in flight and on a
   * daemon too old to have the route (whose 404 settles the fetch). A daemon
   * that answered "no brand configured" resolves to an empty object `{}` —
   * read that as "use the built-in brand", not as "still loading" (the SDK
   * publishes the same contract). See
   * {@link DaemonWorkspaceContextValue.brandSettled} to tell "no value yet"
   * from "the definitive answer arrived" — consumers that clear cached
   * branding must key on that flag rather than on `brand === undefined`, or
   * they never fire on the most common deployment.
   *
   * 日本語
   * 運用者の設定スコープ（システム既定・ユーザー・システム）からデーモンが解決した Web Shell のブランディング。
   * クライアントインスタンスごとに capabilities と並んで 1 回取得される。取得中、およびこのルートを持たない
   * 古いデーモン（404 で取得が確定する）では `undefined` のまま。「ブランド未設定」と答えたデーモンは空オブジェクト
   * `{}` に解決される — これは「読み込み中」ではなく「組み込みのブランドを使う」と読むこと（SDK も同じ契約を公開している）。
   * 「まだ値が無い」と「確定した答えが届いた」を区別するには {@link DaemonWorkspaceContextValue.brandSettled} を参照する。
   * キャッシュしたブランディングをクリアする利用側は `brand === undefined` ではなくこのフラグで判定しなければならない。
   * さもないと、最も一般的なデプロイ形態でクリアが一度も発火しない。
   */
  brand?: DaemonBrand;
  /**
   * True once this client's brand fetch has reached a definitive outcome:
   * the daemon answered (with a brand or `{}`), or answered 404 (no route,
   * so no brand will ever exist there). A retryable failure — a 503 while
   * the runtime starts, a 429, a transport error — is unknown rather than
   * absent and leaves this false, so cached chrome survives a blip.
   * Per-client: resets to false when the client instance changes.
   *
   * 日本語
   * このクライアントのブランド取得が確定的な結果に達したら true になる: デーモンが（ブランドまたは `{}` で）応答した場合、
   * あるいは 404 で応答した場合（ルートが無いので、そこにブランドが存在することはない）。
   * 再試行可能な失敗 — ランタイム起動中の 503、429、通信エラー — は「無い」ではなく「不明」なので false のままにし、
   * 一時的な障害でもキャッシュ済みの外観（chrome）が残るようにする。
   * クライアント単位: クライアントインスタンスが変わると false に戻る。
   */
  brandSettled?: boolean;
  getCapabilities?: () => Promise<DaemonCapabilities>;
  /**
   * Force a fresh `/capabilities` fetch and push the result into the
   * provider's `capabilities` state so consumers re-render. Unlike
   * `getCapabilities` — which memoizes its first in-flight promise for the
   * lifetime of the connection and never calls `setCapabilities` outside the
   * initial mount — this bypasses that cache. Use it after a mutation that
   * changes capabilities (e.g. registering a workspace) so the new state
   * shows without a full page reload.
   *
   * 日本語
   * `/capabilities` を強制的に取得し直し、その結果を Provider の `capabilities` 状態に反映して利用側を再レンダーさせる。
   * 接続中は最初の取得 Promise をメモ化し、初回マウント以外では `setCapabilities` を呼ばない `getCapabilities` と違い、
   * こちらはそのキャッシュを迂回する。capabilities を変える変更操作（例: ワークスペースの登録）の後に使い、
   * ページ全体を再読み込みせずに新しい状態を表示する。
   */
  refreshCapabilities?: () => Promise<DaemonCapabilities>;
  /**
   * Re-issue the brand fetch for the current client, for the recovery path.
   * A retryable failure (503, 429, transport) leaves the brand unsettled —
   * without a re-ask, the in-app chrome renders built-in for the page's
   * lifetime while the tab keeps the cached white-label. A no-op unless the
   * brand is genuinely missing (`brand === undefined && !brandSettled`), so
   * an already-resolved brand is never blanked mid-session and a definitive
   * 404 outcome is not turned back into "loading". The same 404-only settle
   * rule applies to the retry.
   *
   * 日本語
   * 回復経路のために、現在のクライアントでブランド取得をやり直す。再試行可能な失敗（503、429、通信エラー）は
   * ブランドを未確定のまま残す — 問い直さなければ、タブ側はキャッシュしたホワイトラベルを保ったまま、
   * アプリ内の外観はページの寿命が尽きるまで組み込みブランドで描画されてしまう。
   * ブランドが本当に欠けている場合（`brand === undefined && !brandSettled`）以外は何もしないので、
   * 解決済みのブランドがセッション途中で消えることはなく、確定した 404 の結果が「読み込み中」に戻ることもない。
   * 再試行でも同じ「404 のときだけ確定」の規則が適用される。
   */
  refreshBrand?: () => void;
  actions: DaemonWorkspaceActions;
}

// ── File System Types (server-only, no SDK coverage) ────────────────
// ── ファイルシステム関連の型（サーバー専用。SDK に対応する型が無い） ──

export interface DaemonFileStat {
  kind: 'stat';
  path: string;
  type: 'file' | 'directory' | 'symlink' | 'other';
  sizeBytes: number;
  modifiedMs: number;
}

export interface DaemonDirectoryEntry {
  name: string;
  kind: 'file' | 'directory' | 'symlink' | 'other';
  ignored: boolean;
}

export interface DaemonDirectoryListing {
  kind: 'list';
  path: string;
  entries: DaemonDirectoryEntry[];
  truncated: boolean;
}

// ── Workspace Actions ───────────────────────────────────────────────
// ── ワークスペース操作 ──

export interface DaemonGlobOptions {
  maxResults?: number;
  includeIgnored?: boolean;
  cwd?: string;
}

export interface DaemonGlobResult {
  matches: string[];
}

// 【補足】useDaemonChannels が読み込む Channel 情報: catalog（利用可能な Channel 種別）と snapshot（設定済みインスタンス）。
export interface DaemonChannelsResource {
  catalog: DaemonChannelTypeCatalog;
  snapshot: DaemonChannelsSnapshot;
}

// 【補足】Channel 経由で観測された相手（ユーザー・グループ）の一覧。配信先の選択肢などに使う【推測】。
export interface DaemonChannelObservedContacts {
  users: Array<{
    channelName: string;
    id: string;
    label: string;
    lastObservedAt: string;
  }>;
  groups: Array<{
    channelName: string;
    id: string;
    label: string;
    lastObservedAt: string;
  }>;
}

export interface DaemonChannelQrLoginActions {
  /**
   * `clientId` attributes the login to this browser tab. Without it the daemon
   * treats every id-less caller as the same client, so it reattaches a peer's
   * login and lets any of them cancel it.
   *
   * 日本語
   * `clientId` はログインをこのブラウザタブに紐付ける。これが無いとデーモンは ID なしの呼び出し元を
   * すべて同一クライアントとして扱うので、別タブのログインに再接続したり、誰でもそれをキャンセルできたりしてしまう。
   */
  start(
    name: string,
    clientId?: string,
  ): Promise<DaemonChannelQrLoginStartResult>;
  state(loginId: string, clientId?: string): Promise<DaemonChannelQrLoginView>;
  cancel(loginId: string, clientId?: string): Promise<DaemonChannelQrLoginView>;
  /**
   * Release a login while the page is going away. Sent with `keepalive` so the
   * request outlives the document: a reload or tab close runs no React cleanup,
   * so `cancel` alone never fires for the abandonment path operators use most.
   * Best-effort — the session still expires if the request is lost.
   *
   * 日本語
   * ページが閉じられようとしているときにログインを解放する。`keepalive` 付きで送るので、リクエストは
   * ドキュメントの破棄後も生き残る: 再読み込みやタブを閉じる操作では React のクリーンアップが走らないため、
   * 運用者が最もよく使う「放棄」の経路では `cancel` だけでは決して発火しない。
   * ベストエフォート — リクエストが失われても、セッションはいずれ期限切れになる。
   */
  release(
    loginId: string,
    clientId?: string,
    workspaceCwd?: string,
  ): Promise<void>;
}

/**
 * What the channels hook hands its consumers: the identity is the tab's own, so
 * a caller cannot supply one per call. Advertising the wider contract here
 * would promise an attribution the hook does not honour — and with no tab id
 * attached, honouring a caller's would attribute the login to a peer tab.
 *
 * 日本語
 * channels フックが利用側に渡すもの: 識別子はタブ自身のものなので、呼び出し側が呼び出しごとに指定することはできない。
 * ここでより広い契約（clientId 引数付き）を公開すると、フックが守らない紐付けを約束することになる —
 * しかもタブ ID が無い状態で呼び出し側の ID を尊重すれば、ログインを別タブに紐付けてしまう。
 */
export interface DaemonChannelQrLoginHandlers {
  start(name: string): Promise<DaemonChannelQrLoginStartResult>;
  state(loginId: string): Promise<DaemonChannelQrLoginView>;
  cancel(loginId: string): Promise<DaemonChannelQrLoginView>;
  release(loginId: string): Promise<void>;
}

// 【補足】Channel のペアリング（外部ユーザーの利用承認）操作: 申請一覧・承認・承認済み一覧・取り消し。
export interface DaemonChannelPairingActions {
  list(name: string): Promise<DaemonChannelPairingRequestsSnapshot>;
  approve(
    name: string,
    code: string,
  ): Promise<DaemonChannelPairingApprovalResult>;
  approvals(name: string): Promise<DaemonChannelPairingApprovalsSnapshot>;
  revoke(
    name: string,
    request: DaemonChannelPairingRevocationRequest,
  ): Promise<DaemonChannelPairingRevocationResult>;
}

// ── Scheduled Tasks (durable cron, server-only) ─────────────────────
// ── スケジュールタスク（永続化される cron、サーバー専用） ──

/** A durable scheduled task as returned by the daemon. `name`/`enabled` are
 * normalized (never undefined): `name: null` = unnamed, `enabled` defaults to
 * true for tasks created before the field existed.
 *
 * 日本語
 * デーモンが返す永続的なスケジュールタスク。`name`/`enabled` は正規化済み（undefined にならない）:
 * `name: null` は名前なし、`enabled` はこのフィールドが追加される前に作られたタスクでは true が既定値。
 * 【注意: 実装との差異】この JSDoc は DaemonScheduledTask の説明だが、直後に別の JSDoc が続いているため、
 * 実際には下の DaemonScheduledTaskRun の前に置かれており、DaemonScheduledTask 本体（下方）には付いていない。 */
/** One recorded fire of a recurring scheduled task, newest last in
 * {@link DaemonScheduledTask.runs}. Mirrors the daemon's wire shape.
 *
 * 日本語
 * 繰り返しスケジュールタスクの 1 回分の発火記録。{@link DaemonScheduledTask.runs} では新しいものが末尾に並ぶ。
 * デーモンの通信上の形（wire shape）をそのまま写している。 */
export interface DaemonScheduledTaskRun {
  /** Distinguishes runs of the same task at the same timestamp. （同じタスクの同じ時刻の実行同士を区別する ID） */
  runId?: string;
  /** Fire time (epoch ms). （発火時刻（エポックミリ秒）） */
  at: number;
  /** `'scheduled'` (on-time), `'catch-up'` (fired late), or `'manual'` (user
   * "run now"); absent = scheduled.
   *
   * 日本語
   * `'scheduled'`（定刻どおり）、`'catch-up'`（遅れて発火）、`'manual'`（ユーザーの「今すぐ実行」）。
   * 省略時は scheduled とみなす */
  kind?: 'scheduled' | 'catch-up' | 'manual';
  /** The session the fire ran in, when present. Mirrors the daemon's
   * `CronTaskRun.sessionId` so the UI can open the run conversation.
   *
   * 日本語
   * その発火が実行されたセッション（あれば）。UI がその実行の会話を開けるよう、
   * デーモンの `CronTaskRun.sessionId` をそのまま写している */
  sessionId?: string;
  /** The daemon could not create the fresh session requested for this run. （この実行のために要求された新規セッションをデーモンが作成できなかった） */
  sessionDispatchFailed?: boolean;
  /** How the task's gate decided this fire; quiet fires are never recorded. （タスクのゲート（実行前に走らせるシェルコマンド）がこの発火をどう判定したか。何も出力しなかった quiet な発火は記録されない） */
  gate?: 'delivered' | 'failed' | 'blocked';
  /** READ-ONLY legacy compat: a pre-removal version stamped this on a fire whose
   * precondition withheld the prompt. Never written now, but kept so the UI can
   * still mark such stored entries "skipped" instead of showing them as ordinary
   * successful runs. Absent = a real dispatched run.
   *
   * 日本語
   * 読み取り専用の旧互換フィールド。削除前のバージョンが、前提条件によってプロンプトが
   * 送られなかった発火に付けていた印。現在は書き込まれないが、保存済みのそうした記録を通常の成功した
   * 実行として表示せず「スキップ」と表示できるよう残している。省略時は実際に送信された実行 */
  withheld?: boolean;
}

/** Summary of a gated task's recent gate runs, as the daemon keeps it. （ゲート付きタスクの最近のゲート実行の要約。デーモンが保持している形のまま） */
export interface DaemonScheduledTaskGateStatus {
  /** Fire time (epoch ms) of the most recent gate run. （最新のゲート実行の発火時刻（エポックミリ秒）） */
  lastAt: number;
  lastOutcome: 'quiet' | 'delivered' | 'failed' | 'blocked';
  /** Quiet fires since the last delivery. （最後に配信（delivered）してからの quiet な発火の回数） */
  quietSinceDelivery: number;
  lastDeliveredAt?: number;
  /** Failed and blocked fires since the last quiet or delivered one. （最後の quiet または delivered 以降に連続した failed / blocked の発火回数） */
  consecutiveFailures: number;
  lastError?: string;
}

// 【補足】スケジュールタスク本体（上方の「A durable scheduled task ...」の説明が本来この型のもの）。
// cron は cron 式、prompt は発火時にセッションへ送るプロンプト、recurring=false は一回限りのタスク。
export interface DaemonScheduledTask {
  id: string;
  name: string | null;
  cron: string;
  prompt: string;
  recurring: boolean;
  enabled: boolean;
  /** Shell command the owning session runs at each fire outside the model;
   * silence skips the fire, output wakes the session. Null for an ungated task.
   * Views carry it whether or not the daemon advertises `scheduled_task_gate`;
   * the capability says whether POST and PATCH accept it.
   *
   * 日本語
   * 各発火時にモデルの外で所有セッションが実行するシェルコマンド。出力が無ければその発火を
   * スキップし、出力があればセッションを起こす。ゲートなしのタスクでは null。デーモンが `scheduled_task_gate`
   * を公開しているかに関係なくビューには含まれる。POST / PATCH がこれを受け付けるかは capability で分かる */
  gate?: string | null;
  gateStatus?: DaemonScheduledTaskGateStatus | null;
  delivery?: DaemonChannelDelivery;
  createdAt: number;
  lastFiredAt: number | null;
  /** Next scheduled fire (epoch ms), or null for a disabled task. A GET-time
   * snapshot the UI counts down against; it advances on the next reload.
   *
   * 日本語
   * 次回の予定発火時刻（エポックミリ秒）。無効なタスクでは null。GET 時点のスナップショットで、
   * UI はこれを基準にカウントダウンする。次の再読み込みで進む */
  nextRunAt: number | null;
  /** Id of the dedicated session this task is bound to — its transcript is the
   * task's run history. Null for unbound tool-created/legacy tasks.
   *
   * 日本語
   * このタスクに紐付いた専用セッションの ID。その会話履歴がタスクの実行履歴になる。
   * ツールから作られた未紐付けのタスクや旧形式のタスクでは null */
  sessionId: string | null;
  /** `persistent` reuses the task's bound session; `per_run` creates a fresh
   * child session for every scheduled or manual fire.
   *
   * 日本語
   * `persistent` はタスクに紐付いたセッションを再利用し、`per_run` は予定・手動の
   * 発火ごとに新しい子セッションを作る */
  sessionMode?: 'persistent' | 'per_run';
  /** Model service selected for each fresh per-run session. （per_run で新規作成される各セッションに使うモデルサービス） */
  modelServiceId?: string | null;
  /** Named group assigned to each fresh per-run session. （per_run で新規作成される各セッションに割り当てる名前付きグループ） */
  groupId?: string | null;
  /** Bounded, newest-last history of recent fires. Empty for tasks that have
   * not fired (and, by nature, for one-shots — they are deleted on fire).
   *
   * 日本語
   * 最近の発火の履歴。件数に上限があり、新しいものが末尾。まだ発火していないタスクでは空
   * （一回限りのタスクは発火時に削除されるので、その性質上つねに空）。 */
  runs: DaemonScheduledTaskRun[];
  /** The registered workspace this task belongs to, when the aggregated
   * multi-workspace view tagged it client-side. Absent (single-workspace) means
   * the primary workspace. `workspaceId` targets its workspace-qualified route;
   * `workspaceCwd` labels the card. The daemon never sends these — they are
   * attached by the client after a per-workspace fetch.
   *
   * 日本語
   * 複数ワークスペースの集約ビューがクライアント側でタグ付けした、このタスクが属する登録済み
   * ワークスペース。省略（単一ワークスペース）時はプライマリワークスペースを意味する。`workspaceId` は
   * ワークスペース修飾付きルートの宛先に、`workspaceCwd` はカードのラベルに使う。デーモンはこれらを
   * 送らず、ワークスペースごとの取得後にクライアントが付与する */
  workspaceId?: string;
  workspaceCwd?: string;
}

// 【補足】スケジュールタスク作成リクエスト（POST の body）。cron と prompt が必須。
export interface DaemonCreateScheduledTaskRequest {
  cron: string;
  prompt: string;
  /** Omit or null for an unnamed task. （名前なしのタスクにするなら省略または null） */
  name?: string | null;
  /** Defaults to true (fire on every match until deleted/expired). （既定は true（削除・期限切れになるまで cron に一致するたびに発火する）） */
  recurring?: boolean;
  /** Defaults to true. （既定は true） */
  enabled?: boolean;
  /** Reuse an existing live, idle session instead of creating one. （新規作成せず、既存の稼働中かつアイドルなセッションを再利用する） */
  sessionId?: string | null;
  /** Defaults to `persistent` when omitted. （省略時は `persistent`） */
  sessionMode?: 'persistent' | 'per_run';
  /** Model service for fresh per-run sessions. （per_run で新規作成するセッションのモデルサービス） */
  modelServiceId?: string;
  /** Named group for fresh per-run sessions. （per_run で新規作成するセッションの名前付きグループ） */
  groupId?: string;
  /** Gate command; only to a daemon advertising `scheduled_task_gate`, and
   * only on a recurring task.
   *
   * 日本語
   * ゲートコマンド。`scheduled_task_gate` を公開しているデーモンに対してのみ、かつ繰り返しタスクでのみ指定する */
  gate?: string;
  delivery?: DaemonChannelDelivery;
}

/** Partial update. `name: null` (or '') clears the name. Omitted fields are
 * left unchanged.
 *
 * 日本語
 * 部分更新（PATCH）。`name: null`（または ''）で名前を消す。省略したフィールドは変更されない */
export interface DaemonUpdateScheduledTaskRequest {
  cron?: string;
  prompt?: string;
  name?: string | null;
  recurring?: boolean;
  enabled?: boolean;
  sessionMode?: 'persistent' | 'per_run';
  /** Null clears the selected model. （null で選択中のモデルを解除する） */
  modelServiceId?: string | null;
  /** Null clears the selected group. （null で選択中のグループを解除する） */
  groupId?: string | null;
  /** Null (or '') removes the gate. （null（または ''）でゲートを削除する） */
  gate?: string | null;
  /** Null explicitly removes delivery; omission preserves it. （null は配信設定を明示的に削除し、省略すれば現状を維持する） */
  delivery?: DaemonChannelDelivery | null;
}

// 【補足】ワークスペース追加（addWorkspace / addScratchWorkspace）の結果。primary はプライマリか、
// trusted は信頼済み（ツール実行等が許可される）か、persisted は設定に永続化されたか。
export interface DaemonAddWorkspaceResult {
  id: string;
  cwd: string;
  displayName?: string;
  primary: boolean;
  trusted: boolean;
  persisted?: boolean;
}

/**
 * One resident session's incomplete `/goal`, read from its persisted Goal
 * runtime. Paused and blocked goals are included; unloaded sessions are not.
 *
 * 日本語
 * 常駐セッション 1 つ分の未完了の `/goal`（目標を達成するまでエージェントが自律的にターンを繰り返す機能【推測】）。
 * 永続化された Goal ランタイムから読み取る。一時停止中やブロック中のゴールは含まれるが、
 * メモリにロードされていないセッションのものは含まれない。
 */
export interface DaemonGoal {
  /** The session driving this goal; its transcript is the goal's history. （このゴールを進めているセッション。その会話記録がゴールの履歴になる） */
  sessionId: string;
  /** The session's label, or null — the UI falls back to the id. （セッションの表示名、または null（UI は ID で代用する）） */
  displayName: string | null;
  condition: string;
  /** Canonical Goal turns completed so far. （これまでに完了した正規の Goal ターン数） */
  iterations: number;
  setAt: number;
  /** Why the Goal last stopped, or the verifier's most recent reason. （Goal が最後に止まった理由、または検証器（verifier）の直近の判定理由） */
  lastReason?: string;
  /**
   * The owning session is mid-turn. For a goal session that is almost always
   * the loop working, but a manual prompt in the same session sets it too.
   *
   * 日本語
   * 所有セッションがターンの途中にある。ゴール用セッションならほぼ常にループが作業中であることを意味するが、
   * 同じセッションで手動のプロンプトを送った場合にも true になる。
   */
  hasActivePrompt: boolean;
  /** Canonical lifecycle state; UI controls must use its goalId/revision. （正規のライフサイクル状態。UI の操作は必ずこの goalId / revision を使うこと） */
  snapshot: GoalSnapshotV2;
  /** The owning workspace's cwd, tagged client-side by the Goals page (in
   * every listing branch) so opening a goal's session restores it in that
   * workspace's context. Absent when the daemon advertises no workspaces.
   *
   * 日本語
   * 所有ワークスペースの cwd。Goals 画面が（どの一覧取得経路でも）クライアント側でタグ付けし、
   * ゴールのセッションを開いたときにそのワークスペースの文脈で復元できるようにする。
   * デーモンがワークスペースを公開していなければ省略される */
  workspaceCwd?: string;
}

/** The `GET /goals` payload. （`GET /goals` のレスポンス本体） */
export interface DaemonGoalList {
  goals: DaemonGoal[];
  /**
   * Sessions whose goal could not be probed (wedged or dying child). Their
   * goals are missing from `goals`, so a non-zero count means this list is
   * incomplete rather than empty.
   *
   * 日本語
   * ゴールを調べられなかったセッションの数（応答しない、または終了しかけの子プロセス）。それらのゴールは
   * `goals` に含まれないので、0 でなければこの一覧は「空」ではなく「不完全」という意味になる。
   */
  droppedCount: number;
}

/**
 * One `/autofix-pr` watch of a workspace's clone, as `qwen autofix-pr status`
 * lists it (`GET /autofix-pr/watches`, advertised as `autofix_pr_watches`).
 *
 * 日本語
 * ワークスペースのクローンに対する `/autofix-pr` の監視 1 件。`qwen autofix-pr status` が一覧表示する形と同じ
 * （`GET /autofix-pr/watches`、capability 名は `autofix_pr_watches`）。
 * 【補足】autofix-pr は PR のレビューコメントや CI 失敗を監視して自動修正・push する機能【推測】。
 */
export interface DaemonAutofixPrWatch {
  pr: number;
  /** `<owner>/<repo>`. （`<所有者>/<リポジトリ>` の形式） */
  repo: string;
  host: string;
  url: string;
  headRefName: string;
  /** The PR head the watch knows of. （監視が把握している PR の先頭コミット（head）） */
  headSha: string;
  pushes: number;
  maxPushes: number;
  /** The session that owns the watch: maybe no session of this daemon. （監視を所有するセッション。このデーモンのセッションとは限らない） */
  session: string;
  preparedAt: string | null;
  /** The last run of the watch's own gate. （監視自身のゲートが最後に実行された時刻） */
  lastCheck: string | null;
  /** Whether `lastCheck` is within two of the watch's intervals. （`lastCheck` が監視間隔 2 回分以内に収まっているか） */
  checkedRecently: boolean;
  /** The last round's snapshot. （最後のラウンドのスナップショット） */
  lastRound: string | null;
  /** The gate saw the PR end, and the watch was not cleaned up. （ゲートが PR の終了（マージ/クローズ）を検知したが、監視はまだ後片付けされていない） */
  stopped: 'merged' | 'closed' | null;
  /** The task `schedule` recorded, or null for a `--once` round. （`schedule` が記録したタスク。`--once` のラウンドなら null） */
  watch: {
    every: number;
    reply: boolean;
    instructions: string;
    task?: string;
  } | null;
  /** A `cleanup` that kept the worktree ended the watch. （worktree を残したまま `cleanup` が監視を終了させた） */
  ended: { at: string; reason: string } | null;
  /** Items the watch left for a person, newest last. （監視が人間の対応待ちとして残した項目。新しいものが末尾） */
  needsHuman: Array<{ sha: string; at: string; text: string }>;
  worktreeExists: boolean;
  /** True when the watch operates directly in the user's checkout (`--in-place`). （監視がユーザーのチェックアウトで直接作業する（`--in-place`）場合に true） */
  inPlace?: boolean;
  /** A background fix's attempt: `fresh` while it has not ended. （バックグラウンド修正の試行。終わっていない間は `fresh` が true） */
  fix: {
    attempt: string | null;
    startedAt: string | null;
    fresh: boolean;
  } | null;
}

/** The `GET /autofix-pr/watches` payload. （`GET /autofix-pr/watches` のレスポンス本体） */
export interface DaemonAutofixPrWatchList {
  /** False when no git repository is found for the workspace. （ワークスペースに git リポジトリが見つからない場合は false） */
  available: boolean;
  /** The clone's main worktree: two workspaces of one clone list the same
   * watches.
   *
   * 日本語
   * クローンのメイン worktree。同じクローンの 2 つのワークスペースは同じ監視一覧を返す */
  root?: string;
  /** When the daemon read the files, for comparing `lastCheck` with. （デーモンがファイルを読んだ時刻。`lastCheck` と比較するために使う） */
  now?: string;
  watches: DaemonAutofixPrWatch[];
  /** State files that could not be read, with the reason. （読み込めなかった状態ファイルとその理由） */
  unreadable?: Array<{ pr: number; error: string }>;
}

/** Input history kinds persisted per workspace on the daemon. （デーモン上にワークスペースごとに保存される入力履歴の種類） */
export type DaemonInputHistoryKind = 'prompt' | 'shell';

/** Result of `GET /workspace/input-history` (or workspace-qualified). （`GET /workspace/input-history`（またはワークスペース修飾付きルート）の結果） */
export type DaemonInputHistoryResult =
  | { notModified: true }
  | {
      notModified: false;
      kind: DaemonInputHistoryKind;
      entries: string[];
      revision: string;
    };

/** One entry of a Channel's event journal (`GET .../channels/events`). （Channel のイベント journal の 1 件（`GET .../channels/events`）） */
export type DaemonChannelEventEntry = DaemonChannelEvent;

export type DaemonChannelEventList = DaemonChannelEventsSnapshot;

export interface DaemonWorkspacePathSuggestion {
  name: string;
  path: string;
}

export interface DaemonWorkspacePathSuggestions {
  kind: 'workspace-path-suggestions';
  /** Directory the suggestions were listed from. （候補を列挙した元のディレクトリ） */
  dir: string;
  /** Path separator of the daemon host, for appending on accept. （デーモンホストのパス区切り文字。候補を確定したときに連結するために使う） */
  sep: string;
  suggestions: DaemonWorkspacePathSuggestion[];
  truncated: boolean;
}

// 【補足】ディレクトリ選択ダイアログ（デーモンホスト側で開く【推測】）の結果。selected で選択/キャンセルを判別する。
export type DaemonWorkspaceDirectoryPickerResult =
  | {
      kind: 'workspace-directory-picker';
      selected: true;
      path: string;
    }
  | {
      kind: 'workspace-directory-picker';
      selected: false;
    };

// 【補足】DaemonWorkspaceProvider（DaemonWorkspaceProvider.tsx の workspaceActions）が提供する、
// デーモン REST API の操作一覧。各フック（hooks/useDaemonXxx.ts）や画面コンポーネントは
// useDaemonWorkspaceActions() でこれを取得して呼ぶ。メソッドの大半は「プライマリ（Provider の）ワークスペース」
// を対象とし、別ワークスペースを扱う場合は client.workspaceByCwd() のクライアントを使うか workspaceId 引数で指定する。
// `extends Pick<DaemonClient, ...>` は、サブスクリプション（ログイン）関連のメソッドを DaemonClient の型からそのまま取り込む。
export interface DaemonWorkspaceActions
  extends Pick<
    DaemonClient,
    | 'getSubscriptionConfig'
    | 'startSubscriptionLogin'
    | 'getSubscriptionLogin'
    | 'cancelSubscriptionLogin'
    | 'getSubscriptionUserInfo'
    | 'getSubscriptionDefaultModel'
    | 'signOutSubscription'
  > {
  activateSubscription(options?: {
    workspaceCwd?: string;
    signal?: AbortSignal;
    settingsScope?: 'provider' | 'user';
  }): Promise<DaemonSubscriptionActivation>;
  setUiLanguage(
    language: string,
    scope: 'user' | 'workspace',
    workspaceCwd?: string,
  ): Promise<SetUserLanguageResult>;
  // Sessions
  // セッション
  listSessions(
    options?: DaemonSessionListPageOptions,
  ): Promise<DaemonSessionSummary[]>;
  listSessionsPage(
    options?: DaemonSessionListPageOptions,
  ): Promise<DaemonSessionListPage>;
  listSessionGroups(workspaceCwd?: string): Promise<DaemonSessionGroupCatalog>;
  createSessionGroup(
    input: DaemonSessionGroupInput,
    workspaceCwd?: string,
  ): Promise<DaemonSessionGroup>;
  updateSessionGroup(
    groupId: string,
    update: DaemonSessionGroupUpdate,
  ): Promise<DaemonSessionGroup>;
  deleteSessionGroup(groupId: string): Promise<{ deleted: boolean }>;
  updateSessionOrganization(
    sessionId: string,
    update: DaemonSessionOrganizationUpdate,
  ): Promise<DaemonSessionOrganizationResult>;
  deleteSession(sessionId: string): Promise<boolean>;
  deleteSessions(sessionIds: string[]): Promise<{
    removed: string[];
    notFound: string[];
    errors: Array<{ sessionId: string; error: string }>;
  }>;
  exportSession(
    sessionId: string,
    format?: DaemonSessionExportFormat,
  ): Promise<DaemonSessionExportResult>;
  /**
   * Move a session to the archived directory. Idempotent: an
   * already-archived session resolves `true`. Rejects if the daemon
   * reports a per-session error (e.g. an archive/unarchive conflict).
   *
   * 日本語
   * セッションをアーカイブ用ディレクトリへ移動する。冪等（idempotent）: すでにアーカイブ済みのセッションでも
   * `true` で解決する。デーモンがセッション単位のエラー（例: アーカイブ/解除の競合）を報告した場合は reject する。
   */
  archiveSession(sessionId: string): Promise<boolean>;
  /** Restore an archived session to the active directory. Idempotent. （アーカイブ済みのセッションを active ディレクトリに戻す。冪等） */
  unarchiveSession(sessionId: string): Promise<boolean>;

  // Channels
  // Channel（外部チャット連携）
  loadChannels(): Promise<DaemonChannelsResource>;
  listChannelObservedContacts(
    workspaceId?: string,
  ): Promise<DaemonChannelObservedContacts>;
  upsertChannel(
    name: string,
    request: DaemonChannelUpsertRequest,
  ): Promise<DaemonChannelMutationResult>;
  removeChannel(
    name: string,
    request: DaemonRevisionRequest,
  ): Promise<DaemonChannelMutationResult>;
  setChannelStartup(
    name: string,
    request: DaemonChannelStartupRequest,
  ): Promise<DaemonChannelMutationResult>;
  startChannel(name: string): Promise<DaemonChannelMutationResult>;
  stopChannel(name: string): Promise<DaemonChannelMutationResult>;
  restartChannel(name: string): Promise<DaemonChannelMutationResult>;
  channelPairing: DaemonChannelPairingActions;
  channelQrLogin: DaemonChannelQrLoginActions;

  // MCP
  // MCP（Model Context Protocol）サーバー
  ensureRuntime(): Promise<DaemonWorkspaceRuntimeStatus>;
  loadMcpConfig(): Promise<DaemonWorkspaceMcpConfigStatus>;
  loadMcpStatus(): Promise<DaemonWorkspaceMcpStatus>;
  initializeMcp(): Promise<DaemonWorkspaceMcpInitializeResult>;
  reloadMcp(): Promise<DaemonWorkspaceMcpReloadResult>;
  loadMcpTools(serverName: string): Promise<DaemonWorkspaceMcpToolsStatus>;
  loadMcpResources(
    serverName: string,
  ): Promise<DaemonWorkspaceMcpResourcesStatus>;
  restartMcpServer(serverName: string): Promise<DaemonMcpRestartResult>;
  manageMcpServer(
    serverName: string,
    action: DaemonMcpManageAction,
  ): Promise<DaemonMcpManageResult>;
  addRuntimeMcpServer(
    request: DaemonRuntimeMcpAddRequest,
  ): Promise<DaemonRuntimeMcpAddResult>;
  removeRuntimeMcpServer(name: string): Promise<DaemonRuntimeMcpRemoveResult>;
  setMcpServer(
    name: string,
    scope: DaemonMcpConfigScope,
    config: Record<string, unknown>,
  ): Promise<DaemonMcpConfigMutationResult>;
  removeMcpServer(
    name: string,
    scope: DaemonMcpConfigScope,
  ): Promise<DaemonMcpConfigMutationResult>;
  setMcpServerEnabled(
    name: string,
    scope: DaemonMcpConfigScope,
    enabled: boolean,
  ): Promise<DaemonMcpConfigMutationResult>;

  // Daemon status (read-only)
  // デーモンの状態（読み取り専用）
  loadDaemonStatus(
    detail?: DaemonStatusReportDetail,
  ): Promise<DaemonStatusReport>;

  // Token-usage dashboard (read-only)
  // トークン使用量ダッシュボード（読み取り専用）
  loadUsageDashboard(opts?: {
    range?: DaemonUsageRange;
    heatmapDays?: number;
  }): Promise<DaemonUsageDashboard>;

  // Skills
  // スキル（Skills）
  loadSkillsStatus(): Promise<DaemonWorkspaceSkillsStatus>;
  setWorkspaceSkillEnabled(
    skillName: string,
    enabled: boolean,
  ): Promise<DaemonSkillToggleResult>;
  installWorkspaceSkill(
    request: DaemonSkillInstallRequest,
  ): Promise<DaemonSkillMutationResult>;
  deleteWorkspaceSkill(
    skillName: string,
    scope: DaemonSkillScope,
  ): Promise<DaemonSkillMutationResult>;

  // Extensions
  // 拡張機能（extensions）の操作
  loadExtensionsStatus(): Promise<DaemonWorkspaceExtensionsStatus>;
  loadExtensionSummaries(): Promise<DaemonWorkspaceExtensionSummaries>;
  loadExtensionDetails(name: string): Promise<DaemonExtensionEntry>;

  // Tools
  // ツール
  preheatAcp(timeoutMs?: number): Promise<DaemonWorkspaceAcpPreheatResult>;
  loadToolsStatus(): Promise<DaemonWorkspaceToolsStatus>;
  setWorkspaceToolEnabled(toolName: string, enabled: boolean): Promise<unknown>;

  // Settings
  // 設定の読み書き
  loadSettingsStatus(): Promise<DaemonWorkspaceSettingsStatus>;
  setWorkspaceSetting(
    scope: 'workspace' | 'user',
    key: string,
    value: unknown,
    options?: {
      mcpServerMutation?: { operation: 'set' | 'remove'; name: string };
    },
  ): Promise<DaemonSettingUpdateResult>;

  // Memory
  // メモリ（QWEN.md などの永続的な指示ファイル）
  loadMemoryStatus(options?: {
    includeContent?: boolean;
  }): Promise<DaemonWorkspaceMemoryStatus>;
  /**
   * `opts.maxBytes` is how a caller accepts partial content: without a window
   * argument the daemon refuses any file above its own read cap instead of
   * silently handing back a truncated file.
   *
   * 日本語
   * `opts.maxBytes` は呼び出し側が部分的な内容を受け入れることを示す手段である: 読み込み範囲の指定が無い場合、
   * デーモンは自身の読み込み上限を超えるファイルを、黙って切り詰めて返すのではなく拒否する。
   */
  readWorkspaceFile(
    filePath: string,
    opts?: { maxBytes?: number },
  ): Promise<DaemonWorkspaceFile>;
  writeMemory(req: DaemonWriteMemoryRequest): Promise<DaemonWriteMemoryResult>;

  // 【補足】プロンプトから内容を生成する（エージェント定義の自動生成などに使う【推測】）。
  // AsyncGenerator を返すので `for await (const ev of generateContent(...))` でストリーミングのイベントを順に受け取る。
  generateContent(
    prompt: string,
    opts?: { signal?: AbortSignal },
  ): AsyncGenerator<DaemonWorkspaceGenerationEvent>;

  // Agents (CRUD)
  // エージェント（作成・取得・更新・削除）
  listAgents(): Promise<DaemonWorkspaceAgentsStatus>;
  getAgent(
    agentType: string,
    scope?: 'workspace' | 'global',
  ): Promise<DaemonWorkspaceAgentDetail>;
  createAgent(
    req: DaemonCreateAgentRequest,
  ): Promise<DaemonAgentMutationResult>;
  generateAgent(description: string): Promise<DaemonGeneratedAgentContent>;
  deleteAgent(agentType: string, scope?: 'workspace' | 'global'): Promise<void>;

  // Files
  // ファイル
  globWorkspace(
    pattern: string,
    opts?: DaemonGlobOptions,
  ): Promise<DaemonGlobResult>;
  readFileBytes(
    filePath: string,
    opts?: { offset?: number; maxBytes?: number },
  ): Promise<DaemonWorkspaceFileBytes>;
  writeFile(
    req: DaemonWorkspaceFileWriteRequest,
  ): Promise<DaemonWorkspaceFileWriteResult>;
  editFile(
    req: DaemonWorkspaceFileEditRequest,
  ): Promise<DaemonWorkspaceFileEditResult>;
  stat(filePath: string): Promise<DaemonFileStat>;
  listDirectory(dirPath: string): Promise<DaemonDirectoryListing>;

  // Scheduled tasks (durable cron). The optional `workspaceId` targets a
  // registered non-primary workspace's own cron file via the workspace-qualified
  // route; omit it (or pass the primary's) to hit the primary `/scheduled-tasks`
  // surface. The aggregated Web Shell view fans `listScheduledTasks` out over
  // every trusted workspace and threads each task's `workspaceId` back into the
  // mutations.
  //
  // 日本語
  // スケジュールタスク（永続化される cron）。任意の `workspaceId` を指定すると、ワークスペース修飾付きルート経由で
  // 登録済みの非プライマリワークスペース自身の cron ファイルを対象にする。省略する（またはプライマリの ID を渡す）と
  // プライマリの `/scheduled-tasks` を対象にする。Web Shell の集約ビューは `listScheduledTasks` を
  // 信頼済みの全ワークスペースに並行して呼び（fan-out）、各タスクの `workspaceId` を更新系操作に引き回す。
  listScheduledTasks(workspaceId?: string): Promise<DaemonScheduledTask[]>;
  createScheduledTask(
    req: DaemonCreateScheduledTaskRequest,
    workspaceId?: string,
  ): Promise<DaemonScheduledTask>;
  /** Reject before executing a prompt or recording a run when this daemon
   * cannot safely select the exact expected owner.
   *
   * 日本語
   * このデーモンが期待どおりの所有者（セッション）を正確に選べない場合、プロンプトの実行や実行記録の前に reject する。 */
  assertScheduledTaskOwnerSelection(
    expectedSessionId?: string | null,
  ): Promise<void>;
  /** The optional expected owner disambiguates same-id records; null means
   * unbound, while omitting it retains compatibility for unique ids.
   *
   * 日本語
   * 任意の「期待する所有者」は同じ ID のレコード同士を区別する。null は未紐付けを意味し、
   * 省略した場合は ID が一意であるという従来の前提との互換性を保つ。 */
  updateScheduledTask(
    id: string,
    patch: DaemonUpdateScheduledTaskRequest,
    workspaceId?: string,
    expectedSessionId?: string | null,
  ): Promise<DaemonScheduledTask>;
  /** Run now. Persistent tasks are only recorded here and are executed by the
   * caller; per-run tasks are dispatched into a fresh daemon session.
   *
   * 日本語
   * 今すぐ実行する。persistent タスクはここでは記録されるだけで、実行は呼び出し側が行う。
   * per_run タスクはデーモン上の新しいセッションに送られて実行される。 */
  runScheduledTask(
    id: string,
    workspaceId?: string,
    expectedSessionId?: string | null,
  ): Promise<DaemonScheduledTask>;
  deleteScheduledTask(
    id: string,
    workspaceId?: string,
    expectedSessionId?: string | null,
  ): Promise<void>;

  /** The `/autofix-pr` watches of a workspace's clone; `workspaceId` as for
   * `listScheduledTasks`. Only to a daemon advertising `autofix_pr_watches`.
   *
   * 日本語
   * ワークスペースのクローンに対する `/autofix-pr` の監視一覧。`workspaceId` の意味は `listScheduledTasks` と同じ。
   * `autofix_pr_watches` を公開しているデーモンに対してのみ呼ぶ。 */
  listAutofixPrWatches(workspaceId?: string): Promise<DaemonAutofixPrWatchList>;

  /** Workspace-scoped prompt/shell input history (`workspace_input_history`). （ワークスペース単位のプロンプト/シェル入力履歴（capability 名 `workspace_input_history`）） */
  loadInputHistory(opts: {
    kind: DaemonInputHistoryKind;
    limit?: number;
    workspaceId?: string;
    ifNoneMatch?: string;
  }): Promise<DaemonInputHistoryResult>;
  recordInputHistory(opts: {
    kind: DaemonInputHistoryKind;
    entry: string;
    workspaceId?: string;
  }): Promise<void>;

  /** The provider workspace's Channel event journal, newest last. A scoped
   * workspace reads its own through its client.
   *
   * 日本語
   * Provider のワークスペースの Channel イベント journal（新しいものが末尾）。別のワークスペースは
   * そのワークスペース用クライアント経由で自身のものを読む（useDaemonChannelEvents.ts 参照）。 */
  listChannelEvents(
    query?: DaemonChannelEventsQuery,
  ): Promise<DaemonChannelEventList>;

  // Goals (session-scoped runtimes, listed workspace-wide). `workspaceId` as
  // for `listScheduledTasks`: the aggregated Web Shell view fans `listGoals`
  // out over every operable workspace; undefined targets the primary surface.
  //
  // 日本語
  // Goal（セッション単位のランタイムだが、一覧はワークスペース全体で取得する）。`workspaceId` の意味は
  // `listScheduledTasks` と同じ: Web Shell の集約ビューは `listGoals` を操作可能な全ワークスペースに並行して呼び、
  // undefined ならプライマリを対象にする。
  listGoals(workspaceId?: string): Promise<DaemonGoalList>;
  controlGoal(
    sessionId: string,
    request: GoalControlRequest,
  ): Promise<GoalStateResponse>;
  /** Drop a session's goal hook. No-op when that session has no active goal. （セッションのゴール用フックを外す。そのセッションに有効なゴールが無ければ何もしない） */
  clearGoal(sessionId: string): Promise<{ cleared: boolean }>;

  // Providers / env (read-only diagnostics)
  // プロバイダー / 環境（読み取り専用の診断情報）
  loadProviders(workspaceCwd?: string): Promise<DaemonWorkspaceProvidersStatus>;
  loadEnv(): Promise<DaemonWorkspaceEnvStatus>;
  loadPreflight(): Promise<DaemonWorkspacePreflightStatus>;

  // Workspace init
  // ワークスペースの初期化
  initWorkspace(opts?: { force?: boolean }): Promise<DaemonInitWorkspaceResult>;

  // Agent update
  // エージェントの更新
  updateAgent(
    agentType: string,
    req: DaemonUpdateAgentRequest,
    scope?: 'workspace' | 'global',
  ): Promise<DaemonAgentMutationResult>;

  // Extensions
  // 拡張機能（extensions）の操作
  installExtension(
    params: ExtensionInstallRequest,
    clientId?: string,
  ): Promise<ExtensionInstallResponse>;
  installExtensionArchive(
    params: ExtensionArchiveInstallRequest,
    clientId?: string,
  ): Promise<ExtensionInstallResponse>;
  extensionOperationStatus(
    operationId: string,
  ): Promise<ExtensionOperationStatus>;
  activeExtensionOperations(): Promise<ExtensionActiveOperations>;
  respondToExtensionInteraction(
    operationId: string,
    interactionId: string,
    response: ExtensionInteractionResponse,
    clientId?: string,
  ): Promise<ExtensionInteractionResponseResult>;
  checkExtensionUpdates(
    clientId?: string,
  ): Promise<ExtensionUpdateCheckResponse>;
  refreshExtensions(clientId?: string): Promise<ExtensionRefreshResponse>;
  enableExtension(
    name: string,
    params: ExtensionScopeRequest,
    clientId?: string,
  ): Promise<ExtensionMutationResponse>;
  disableExtension(
    name: string,
    params: ExtensionScopeRequest,
    clientId?: string,
  ): Promise<ExtensionMutationResponse>;
  updateExtension(
    name: string,
    clientId?: string,
  ): Promise<ExtensionMutationResponse>;
  uninstallExtension(
    name: string,
    clientId?: string,
  ): Promise<ExtensionMutationResponse>;

  // Auth device-flow
  // 認証のデバイスフロー（device flow）
  startDeviceFlow(
    providerId: DaemonAuthProviderId,
  ): Promise<DaemonDeviceFlowStartResult>;
  getDeviceFlow(
    deviceFlowId: string,
    opts?: { signal?: AbortSignal },
  ): Promise<DaemonDeviceFlowState>;
  cancelDeviceFlow(deviceFlowId: string): Promise<void>;
  getAuthStatus(): Promise<DaemonAuthStatusSnapshot>;
  getAuthProviders(): Promise<DaemonAuthProviderCatalog>;
  installAuthProvider(
    req: DaemonAuthProviderInstallRequest,
  ): Promise<DaemonAuthProviderInstallResult>;
  deleteModel(
    target: DaemonModelDeleteRequest,
  ): Promise<DaemonModelDeleteResult>;

  // Workspace management
  // ワークスペース管理
  addWorkspace(
    cwd: string,
    options?: { persist?: boolean; displayName?: string },
  ): Promise<DaemonAddWorkspaceResult>;
  addScratchWorkspace(): Promise<DaemonAddWorkspaceResult>;
  startGitWorkspaceClone(input: {
    url: string;
    target: string;
  }): Promise<{ jobId: string }>;
  getGitWorkspaceCloneJob(jobId: string): Promise<DaemonGitCloneJob>;
  cancelGitWorkspaceClone(jobId: string): Promise<DaemonGitCloneJob>;
  suggestWorkspacePaths(
    prefix: string,
  ): Promise<DaemonWorkspacePathSuggestions>;
  pickWorkspaceDirectory(): Promise<DaemonWorkspaceDirectoryPickerResult>;
  updateWorkspace(
    workspaceSelector: string,
    update: DaemonWorkspaceUpdate,
  ): Promise<DaemonWorkspaceCapability>;
  listWorkspaceDirectories(
    workspaceSelector: string,
  ): Promise<DaemonWorkspaceDirectories>;
  addWorkspaceDirectory(
    workspaceSelector: string,
    path: string,
  ): Promise<DaemonWorkspaceDirectoriesMutation>;
  removeWorkspaceDirectory(
    workspaceSelector: string,
    path: string,
  ): Promise<DaemonWorkspaceDirectoriesMutation>;
  removeWorkspace(
    workspaceId: string,
    options?: { force?: boolean; timeoutMs?: number },
  ): Promise<DaemonWorkspaceRemovalResult>;

  // Workspace artifact library
  // ワークスペースの成果物（artifact）ライブラリ
  artifactLibrary(
    workspaceSelector: string,
    options?: { signal?: AbortSignal },
  ): Promise<DaemonWorkspaceArtifactLibraryResult>;
  artifactLibraryStream(
    workspaceSelector: string,
    options?: { signal?: AbortSignal },
  ): AsyncGenerator<DaemonWorkspaceArtifactLibraryStreamEvent>;
}

// 【補足】SDK の型を、このモジュール経由でも import できるよう再エクスポートする（./index.ts から公開される）。
export type {
  DaemonArtifactLibraryMemberError,
  DaemonArtifactLibrarySessionEnvelope,
  DaemonArtifactLibrarySessionMetadata,
  DaemonChannelQrLoginStartResult,
  DaemonChannelQrLoginView,
  DaemonWorkspaceArtifactLibraryResult,
  DaemonWorkspaceArtifactLibraryStreamEvent,
} from '@qwen-code/sdk/daemon';
