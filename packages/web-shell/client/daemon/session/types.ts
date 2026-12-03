/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Web Shell クライアントが daemon（qwen-code のバックグラウンド
// サーバー）のセッションを扱うための「型定義だけ」を集めたモジュール。実行時コードは持たない。
// - DaemonConnectionState: 接続状態・現在のセッション・モデル・トークン使用量などの UI 向けスナップショット
// - DaemonSessionProviderProps: React の DaemonSessionProvider（DaemonSessionProvider.tsx）に渡す設定
// - DaemonSessionActions: プロンプト送信・セッション作成/読み込み・権限応答などの操作群（actions.ts で実装）
// - DaemonSessionNotice / DaemonPromptSettledEvent: UI 通知・ターン完了通知の型
// 主な利用者: daemon/session/DaemonSessionProvider.tsx、daemon/session/actions.ts、
// daemon/session/session-context.ts、daemon/useDaemonChatController.ts、daemon/workspace/*。
// 【補足】`import type` は型情報だけを取り込む ESM 構文で、コンパイル後の JS からは消える
// （Java の import と違い、実行時のモジュール読み込みを発生させない）。

import type { ReactNode } from 'react';
import type {
  CreateSessionRequest,
  DaemonBranchSessionRequest,
  DaemonWorktreeBranchResult,
  DaemonWorktreeHandoffResult,
  DaemonCapabilities,
  DaemonBackgroundTurn,
  DaemonEvent,
  DaemonApprovalMode,
  DaemonApprovalModeResult,
  DaemonAvailableCommand,
  DaemonForkSessionResult,
  DaemonInputAnnotation,
  DaemonSessionBtwResult,
  DaemonSessionGenerationEvent,
  DaemonSessionAttachmentReference,
  DaemonSessionAttachmentData,
  DaemonMidTurnMessageResult,
  DaemonMidTurnMessagesResult,
  DaemonRemoveMidTurnMessageResult,
  DaemonSendMidTurnMessagesNowResult,
  DaemonPendingPromptsResult,
  DaemonRemovePendingPromptResult,
  DaemonSessionContextStatus,
  DaemonSessionSavedWorkflowDetail,
  DaemonSessionContextUsageStatus,
  DaemonSessionRecapResult,
  DaemonRewindResult,
  DaemonRewindSnapshotInfo,
  DaemonSession,
  DaemonSessionClient,
  DaemonSessionPrInfo,
  DaemonSessionSummary,
  DaemonSessionSupportedCommandsStatus,
  DaemonSessionCancelableTaskKind,
  DaemonSessionTaskRuntimeStatus,
  DaemonSessionTasksStatus,
  DaemonSessionWorkflowTaskStatus,
  DaemonSessionWorkflowTasksStatus,
  DaemonSessionStatsStatus,
  DaemonSessionArtifact,
  DaemonSessionArtifactsEnvelope,
  DaemonSessionArtifactInput,
  DaemonSessionArtifactMutationResult,
  SessionSourceInput,
  SessionSourcesResult,
  SessionSourceUpsertResult,
  SessionSourceRemoveResult,
  DaemonSkillToggleMutation,
  DaemonShellCommandResult,
  DaemonTranscriptBlock,
  DaemonTranscriptStore,
  DaemonWorkspaceGitStatus,
  DaemonWorkspaceProvidersStatus,
  DaemonStandaloneCreationRecovery,
  DaemonStandaloneWorkingDirectory,
  HeartbeatResult,
  GoalControlRequest,
  GoalSnapshotV2,
  GoalStateResponse,
  PermissionResponse,
  PromptContentBlock,
  PromptResult,
  ReasoningSelection,
  SessionMetadataResult,
  SetModelResult,
} from '@qwen-code/sdk/daemon';

// 【補足】文字列リテラルのユニオン型（union type）。Java の enum に近いが、実体は単なる文字列で、
// 列挙した値以外を代入するとコンパイルエラーになる。daemon との接続ライフサイクルを表す。
export type DaemonConnectionStatus =
  | 'idle'
  | 'connecting'
  | 'connected'
  | 'disconnected'
  | 'error';

// 【補足】非同期処理の途中でセッションが切り替わっていないかを判定するためのガード。
// capture() で「今の所有者」を記録し、await の後で isCurrent() が false なら結果を破棄する、
// という使い方を想定している【推測】（古いリクエストの応答が新しいセッションの状態を上書きするのを防ぐ）。
export interface DaemonSessionOwnerSnapshot {
  isCurrent(): boolean;
}

export interface DaemonSessionOwnerGuard {
  capture(options?: { includeRecovery?: boolean }): DaemonSessionOwnerSnapshot;
}

// 【補足】判別可能なユニオン型（discriminated union）。`kind` の値で分岐すると TypeScript が
// 残りのプロパティ（workspace なら cwd）を型レベルで絞り込む。
// - workspace: 登録済みワークスペース（作業ディレクトリ cwd）に紐づくセッション
// - standalone: プロジェクトに紐づかない単独セッション
// - live: Live 用のコンテキスト（ワークスペース cwd を持たない）
export type DaemonProductSessionContext =
  | { kind: 'workspace'; cwd: string }
  | { kind: 'standalone' }
  | { kind: 'live' };

export interface DaemonStandaloneConnectionState {
  projectlessOutputDirectory?: string;
  workingDirectory?: DaemonStandaloneWorkingDirectory;
  creationRecovery?: DaemonStandaloneCreationRecovery;
  errorCode?: string;
}

// 【補足】Workflow モードの状態。requested=ユーザーが要求したか、available=daemon が対応しているか、
// effective=実際に有効か、reason=有効にならない理由。
export interface DaemonWorkflowMode {
  requested: boolean;
  available: boolean;
  effective: boolean;
  reason?: string;
}

export type DaemonWorkflowModeStatus =
  | 'unbound'
  | 'unknown'
  | 'syncing'
  | 'ready'
  | 'unsupported';

// 【補足】UI が参照する接続状態の全体スナップショット。DaemonSessionProvider が保持・更新し、
// session-context.ts 経由で React コンポーネントへ配られる。`?` 付きプロパティは省略可能
// （undefined になりうる）で、Java の nullable フィールドに近い。
export interface DaemonConnectionState {
  status: DaemonConnectionStatus;
  runtimeStopped?: boolean;
  runtimeStopPersistenceUnconfirmed?: boolean;
  capacityRecovery?: {
    error: unknown;
    sessionId: string;
    sessionContext?: DaemonProductSessionContext;
    mode: 'load' | 'resume';
  };
  sessionId?: string;
  /**
   * Daemon-confirmed client identity bound to this session (the value sent as
   * `X-Qwen-Client-Id`). Consumers use it to recognize their OWN
   * originator-stamped legacy frames. Stable-id mid-turn queues are shared by
   * the session and do not use this id as an ownership boundary.
   *
   * 日本語
   * このセッションに紐づくことを daemon が確認したクライアント ID（`X-Qwen-Client-Id`
   * ヘッダーで送る値）。利用側はこれを使って、送信元（originator）が刻印された旧形式フレームの
   * うち「自分自身が送ったもの」を見分ける。安定 ID を持つ mid-turn キュー（ターン実行中に
   * 追加入力されたメッセージのキュー）はセッション全体で共有され、この ID を所有権の境界には使わない。
   */
  clientId?: string;
  /** Explicit product and restore context for the current or pending session. （現在または保留中のセッションの、明示的なプロダクト/復元コンテキスト） */
  sessionContext?: DaemonProductSessionContext;
  /** Product workspace cwd. Always absent for standalone and Live contexts. （プロダクトのワークスペース cwd。standalone と Live のコンテキストでは常に存在しない） */
  workspaceCwd?: string;
  /** Standalone-only working-directory and outcome recovery state. （standalone 専用の作業ディレクトリと、作成結果の回復状態） */
  standaloneSession?: DaemonStandaloneConnectionState;
  /** Current Git branch, short detached-HEAD hash, or undefined outside Git. （現在の Git ブランチ。detached HEAD なら短縮ハッシュ、Git 管理外なら undefined） */
  gitBranch?: string;
  /**
   * Last enriched working-tree summary for the current workspace, pushed by
   * the daemon via `git_status_changed` (only set when the event's
   * workspaceCwd matches this connection's workspace).
   *
   * 日本語
   * 現在のワークスペースについて、daemon が `git_status_changed` イベントで送ってきた最新の
   * 作業ツリー概要（付加情報つき）。イベントの workspaceCwd がこの接続のワークスペースと
   * 一致したときだけ設定される。
   */
  gitStatus?: DaemonWorkspaceGitStatus;
  commands?: DaemonCommandInfo[];
  skills?: string[];
  models?: DaemonModelInfo[];
  currentModel?: string;
  reasoning?: DaemonReasoningControls;
  workflowMode?: DaemonWorkflowMode;
  workflowModeStatus?: DaemonWorkflowModeStatus;
  workflowModePending?: boolean;
  currentMode?: string;
  planExecutionMode?: string;
  displayName?: string;
  titleSource?: 'manual' | 'auto';
  /** Latest main-conversation model usage event. （メイン会話の最新のモデル使用量イベント） */
  tokenUsage?: DaemonTokenUsage;
  /** Authoritative Goal v2 state for the current session. （現在のセッションの、正とみなす Goal v2 の状態） */
  goalState?: GoalSnapshotV2;
  backgroundTurn?: DaemonBackgroundTurn;
  /** Browser-owned send, including the gap before an authoritative user echo. （このブラウザが行った送信。daemon から正式なユーザー発言のエコーが届くまでの空白期間も含む） */
  localPrompt?: { sessionId: string; startedAt: number };
  /** Stops a lagging live-state snapshot from reviving the finished execution. （遅れて届いた live-state スナップショットが、完了済みの実行を復活させないようにする） */
  finishedBackgroundTurnId?: string;
  /** Local monotonic time; orders background events against live-state requests. （ローカルの単調増加時刻。バックグラウンドイベントと live-state リクエストの前後関係を決める） */
  backgroundTurnObservedAt?: number;
  /** Current context-window occupancy, used with contextWindow for percentages. （現在のコンテキストウィンドウ使用トークン数。contextWindow と組み合わせて使用率％を出す） */
  tokenCount?: number;
  contextWindow?: number;
  providers?: DaemonWorkspaceProvidersStatus;
  supportedCommands?: DaemonSessionSupportedCommandsStatus;
  context?: DaemonSessionContextStatus;
  capabilities?: DaemonCapabilities;
  /** True while the current session transcript is being loaded. （現在のセッションのトランスクリプト（会話履歴）を読み込み中の間 true） */
  loadingTranscript?: boolean;
  /** True while replaying buffered events after a reconnect. （再接続後、バッファされたイベントを再生（replay）している間 true） */
  catchingUp?: boolean;
  /**
   * Restored artifact snapshot embedded in the load response. Available before
   * the replay renders so a session-level artifact entry can appear early;
   * live updates still come from the gated artifact fetch.
   *
   * 日本語
   * セッション読み込み応答に埋め込まれて返ってきた、復元済みアーティファクトのスナップショット。
   * イベント再生の描画より先に手に入るので、セッション単位のアーティファクト項目を早めに表示できる。
   * ライブ更新は引き続き、ゲート付きのアーティファクト取得（fetch）から来る。
   */
  restoredArtifacts?: DaemonSessionArtifact[];
  /**
   * Session the restoredArtifacts snapshot belongs to. The optimistic session
   * switch moves sessionId before the new restore lands, so consumers must
   * only use the snapshot when this matches the current sessionId — otherwise
   * the previous session's artifacts leak under the new one.
   *
   * 日本語
   * restoredArtifacts スナップショットが属するセッション。楽観的（optimistic）なセッション切替では
   * 新しい復元が届く前に sessionId が先に変わるため、利用側はこの値が現在の sessionId と一致する
   * ときだけスナップショットを使うこと。そうしないと前のセッションのアーティファクトが新しい
   * セッションの下に漏れて表示される。
   */
  restoredArtifactsSessionId?: string;
  /**
   * Artifact count captured from the session-list summary at click time, so
   * the header artifact entry can show it before the load response lands.
   * A hint only: the load-embedded snapshot and the gated fetch supersede it,
   * and the provider clears it once authoritative data commits.
   *
   * 日本語
   * クリック時点のセッション一覧サマリーから取ったアーティファクト件数。読み込み応答が届く前から
   * ヘッダーのアーティファクト項目に件数を表示するために使う。あくまでヒントで、読み込み応答に
   * 埋め込まれたスナップショットやゲート付き取得の結果が優先され、正式データが確定したら
   * プロバイダーがこの値を消す。
   */
  artifactCountHint?: number;
  /**
   * Session the artifactCountHint belongs to. Same keying contract as
   * restoredArtifactsSessionId: consumers must only use the hint when this
   * matches the current sessionId.
   *
   * 日本語
   * artifactCountHint が属するセッション。restoredArtifactsSessionId と同じキー付けの約束で、
   * この値が現在の sessionId と一致するときだけヒントを使うこと。
   */
  artifactCountHintSessionId?: string;
  error?: string;
  /** Latest HTTP error status kept for diagnostics; use missingSession for UI. （診断用に保持する直近の HTTP エラーステータス。UI 表示の判断には missingSession を使う） */
  errorStatus?: number;
  /** True only when the server confirmed the current session is missing. （現在のセッションが存在しないことをサーバーが確認した場合にだけ true） */
  missingSession?: boolean;
  /**
   * True while the connection is parked on the daemon's terminal 409
   * `session_archived` answer for the session it tried to load.
   *
   * 日本語
   * 読み込もうとしたセッションに対して daemon が最終的な 409 `session_archived`（アーカイブ済み）を
   * 返し、接続がその状態で止まっている間 true。
   */
  sessionArchived?: boolean;
}

// 【補足】推論（reasoning / thinking）設定の UI 用コントロール。`Exclude<T, U>` は T のユニオンから
// U を除いた型を作るユーティリティ型で、ここでは 'none' と 'default' を除いた具体的な effort 値だけを表す。
export interface DaemonReasoningControls {
  enabled: boolean;
  effort: ReasoningSelection;
  efforts: Array<Exclude<ReasoningSelection, 'none' | 'default'>>;
  /** The model default when the daemon advertises one. （daemon が通知している場合の、モデルのデフォルト effort） */
  defaultEffort?: Exclude<ReasoningSelection, 'none' | 'default'>;
  enableValue?: 'default';
  canEnable?: false;
  /** Defaults to true. False means effort is mutable but thinking is required. （デフォルトは true。false は effort は変更できるが thinking を無効化できない、という意味） */
  canDisable?: boolean;
}

export interface DaemonTokenUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  thoughtTokens?: number;
  cachedReadTokens?: number;
}

// 【補足】DaemonSessionProvider（DaemonSessionProvider.tsx の React コンポーネント）の props。
// 接続先・認証・読み込むセッション・メモリ上限・再接続/ハートビートの挙動をまとめて指定する。
export interface DaemonSessionProviderProps {
  /** Daemon base URL. Optional when nested inside DaemonWorkspaceProvider (inherited). （daemon のベース URL。DaemonWorkspaceProvider の内側に置く場合は継承されるので省略可） */
  baseUrl?: string;
  /** Bearer token. Optional when nested inside DaemonWorkspaceProvider (inherited). （Bearer トークン。DaemonWorkspaceProvider の内側に置く場合は継承されるので省略可） */
  token?: string;
  /** Legacy workspace context. Do not combine with standalone or Live context. （旧来のワークスペース指定。standalone や Live コンテキストと併用しないこと） */
  workspaceCwd?: string;
  /** Explicit product context. Legacy callers may continue using workspaceCwd. （明示的なプロダクトコンテキスト。旧来の呼び出し側は workspaceCwd を使い続けてもよい） */
  sessionContext?: DaemonProductSessionContext;
  // 【補足】`import('./session-adapter.js').X` は型の位置で使う「インライン import 型」。
  // ファイル先頭に import を書かずに他モジュールの型を参照できる（実行時の読み込みは発生しない）。
  sessionAdapter?: import('./session-adapter.js').WebShellSessionAdapter;
  /** Session id to load. Undefined keeps the page empty until a prompt creates one. （読み込むセッション ID。undefined ならプロンプトでセッションが作られるまでページは空のまま） */
  sessionId?: string;
  /** Stable client identity to reuse for session-scoped daemon requests. （セッション単位の daemon リクエストで使い回す、安定したクライアント ID） */
  clientId?: string;
  /**
   * Creator attribution forwarded on workspace session load/resume. The
   * daemon applies it only when the restored session has no persisted source,
   * so a host (e.g. the VS Code companion) reclaims its pre-attribution
   * sessions on first open without ever overwriting existing attribution.
   *
   * 日本語
   * ワークスペースセッションの load/resume 時に転送する「作成元」の帰属情報。daemon は、復元した
   * セッションに永続化された作成元が無い場合にだけこれを適用する。そのため、ホスト（例: VS Code
   * コンパニオン）は帰属情報が導入される前に作ったセッションを初回オープン時に自分のものとして
   * 取り戻せ、既存の帰属情報を上書きすることはない。
   */
  sessionSourceType?: string;
  // 【補足】`Omit<T, K>` は型 T からプロパティ K を取り除いた型を作るユーティリティ型。
  /** Extra create-session options, excluding workspaceCwd which is owned by the provider. （セッション作成時の追加オプション。workspaceCwd はプロバイダーが管理するので除外） */
  createSessionRequest?: Omit<CreateSessionRequest, 'workspaceCwd'>;
  /** Maximum queued SSE events requested from the daemon per subscription. （購読 1 本あたり、daemon 側にキューしてもらう SSE イベントの最大数） */
  maxQueued?: number;
  /** Maximum normalized transcript blocks retained in memory. （メモリに保持する正規化済みトランスクリプトブロックの最大数） */
  maxBlocks?: number;
  /**
   * Maximum estimated bytes of transcript blocks retained in memory.
   * Trimming evicts oldest blocks until the estimate is back under this
   * budget; a block-count window alone is not a memory ceiling because
   * blocks can carry large raw tool payloads. Defaults to the transcript
   * store's built-in budget.
   *
   * 日本語
   * メモリに保持するトランスクリプトブロックの推定バイト数の上限。切り詰め（trimming）では、
   * 推定値がこの予算を下回るまで古いブロックから追い出す。ブロックは大きな生のツール出力を
   * 持ちうるため、ブロック数の上限だけではメモリの天井にならない。デフォルトはトランスクリプト
   * ストア組み込みの予算。
   */
  maxRetainedBytes?: number;
  /** Latest persisted records requested during an existing-session load. （既存セッションの読み込み時に要求する、永続化済みレコードの最新件数） */
  historyPageSize?: number;
  /** Keep the full subagent transcript, or retain only bounded root summaries. （サブエージェントのトランスクリプトを全部保持するか、上限付きのルート要約だけ保持するか） */
  subagentTranscriptMode?: 'full' | 'summary';
  /** Hide this client's own user prompt echo when the daemon replays events. （daemon がイベントを再生するとき、このクライアント自身が送ったユーザープロンプトのエコーを隠す） */
  suppressOwnUserEcho?: boolean;
  /** Attach raw daemon events to normalized transcript blocks for debugging. （デバッグ用に、正規化済みトランスクリプトブロックへ元の daemon イベントを添付する） */
  includeRawEvent?: boolean;
  /**
   * Fetch the branch during initialization and session loading. Defaults to
   * true; disable when the UI owns Git status loading. Changing this option
   * reconnects the session.
   *
   * 日本語
   * 初期化時とセッション読み込み時に Git ブランチを取得する。デフォルトは true。UI 側が Git 状態の
   * 読み込みを担当する場合は無効にする。このオプションを変更するとセッションが再接続される。
   */
  prefetchGitBranch?: boolean;
  /**
   * Preload sessionless Skills. Defaults to true; disable when the UI loads
   * Skills on demand. Changing this option reconnects the session.
   *
   * 日本語
   * セッションに依存しない Skills を事前読み込みする。デフォルトは true。UI が必要時に Skills を
   * 読み込む場合は無効にする。このオプションを変更するとセッションが再接続される。
   */
  prefetchSkills?: boolean;
  /** Connect to the daemon automatically on mount. （マウント時に自動で daemon へ接続する） */
  autoConnect?: boolean;
  /** Reconnect automatically after recoverable daemon/session failures. （回復可能な daemon/セッション障害の後に自動で再接続する） */
  autoReconnect?: boolean;
  /**
   * Restart a live SSE event stream after each accepted prompt. A stream that
   * is already down is always rebuilt immediately on prompt admission,
   * regardless of this flag.
   *
   * 日本語
   * プロンプトが受理されるたびに、稼働中の SSE（Server-Sent Events）イベントストリームを張り直す。
   * すでに切れているストリームは、このフラグに関係なくプロンプト受理時に必ず即座に再構築される。
   */
  restartEventStreamOnPrompt?: boolean;
  /** Initial reconnect delay in milliseconds. （再接続の初回待ち時間（ミリ秒）） */
  reconnectDelayMs?: number;
  /** Maximum reconnect delay in milliseconds after backoff. （バックオフ後の再接続待ち時間の上限（ミリ秒）） */
  maxReconnectDelayMs?: number;
  /** Interval in milliseconds for client heartbeat checks. （クライアントのハートビート確認の間隔（ミリ秒）） */
  heartbeatIntervalMs?: number;
  /** Consecutive heartbeat failures before marking the session disconnected. （セッションを切断扱いにするまでの、ハートビート連続失敗回数） */
  heartbeatFailureThreshold?: number;
  /** Optional user-facing fallback warnings for partial session load failures. （セッション読み込みが部分的に失敗したときに表示する、任意のユーザー向け警告文） */
  loadWarnings?: {
    /** Warning shown when model/provider status cannot be loaded. （モデル/プロバイダー状態を読み込めないときの警告） */
    models?: string;
    /** Warning shown when supported command metadata cannot be loaded. （対応コマンドのメタデータを読み込めないときの警告） */
    commands?: string;
    /** Warning shown when session context metadata cannot be loaded. （セッションコンテキストのメタデータを読み込めないときの警告） */
    context?: string;
  };
  /** React children rendered inside the daemon session contexts. （daemon セッションのコンテキスト内に描画される React の子要素） */
  children: ReactNode;
}

// 【補足】プロンプトの進行状態。idle=何もしていない、waiting=送信済みで応答待ち、
// streaming=モデル応答をストリーミング受信中。
export type DaemonPromptStatus = 'idle' | 'waiting' | 'streaming';

// 【補足】ターン（1 回のプロンプト→応答）の最終結果。turn-notification-context.ts などが
// 完了通知を出すかどうかの判断に使う。
export type DaemonPromptSettlementOutcome =
  | 'completed'
  | 'cancelled'
  | 'failed';

export interface DaemonPromptSettledEvent {
  sessionId: string;
  promptId: string;
  outcome: DaemonPromptSettlementOutcome;
  /**
   * The client that submitted the prompt, from the terminal frame's
   * envelope. Lets a submitter recognise its own turn when the admission
   * response never reached it.
   *
   * 日本語
   * プロンプトを送信したクライアント。終端フレームのエンベロープから取り出す。受理（admission）の
   * 応答が届かなかった場合でも、送信者が「これは自分のターンだ」と認識できるようにする。
   */
  originatorClientId?: string;
  /** Daemon terminal reason. Present for completed and cancelled turns. （daemon が返した終了理由。completed と cancelled のターンで存在する） */
  stopReason?: string;
  error?: {
    message: string;
    code?: string;
  };
}

// 【補足】関数型の型エイリアス。Java の関数型インターフェース（Consumer<T> など）に相当する。
export type DaemonPromptSettledListener = (
  event: DaemonPromptSettledEvent,
) => void;

// 【補足】リスナーを登録し、戻り値の関数を呼ぶと登録解除される（unsubscribe）購読関数の型。
// React の useEffect のクリーンアップでそのまま返せる形。
export type DaemonPromptSettlementSubscribe = (
  listener: DaemonPromptSettledListener,
) => () => void;

// 【補足】以下は UI に表示する通知（notice）の分類。severity=重大度、category=原因の種類、
// operation=どの操作で発生したか。
export type DaemonNoticeSeverity = 'info' | 'warning' | 'error';

export type DaemonNoticeCategory =
  | 'validation'
  | 'user_action'
  | 'connection'
  | 'protocol'
  | 'lifecycle'
  | 'system';

export type DaemonNoticeOperation =
  | 'send_prompt'
  | 'continue_session'
  | 'send_shell_command'
  | 'switch_model'
  | 'set_reasoning_effort'
  | 'set_workflow_mode'
  | 'set_approval_mode'
  | 'submit_permission'
  | 'cancel_prompt'
  | 'attach_session'
  | 'load_session'
  | 'resume_session'
  | 'create_session'
  | 'close_session'
  | 'rename_session'
  | 'bind_session_pr'
  | 'release_session'
  | 'list_sessions'
  | 'load_context'
  | 'load_context_usage'
  | 'load_tasks'
  | 'load_artifacts'
  | 'read_attachment'
  | 'remove_attachment'
  | 'cancel_task'
  | 'control_workflow'
  | 'run_saved_workflow'
  | 'read_saved_workflow'
  | 'load_goal'
  | 'control_goal'
  | 'clear_goal'
  | 'load_stats'
  | 'rewind_snapshots'
  | 'rewind_session'
  | 'refresh_commands'
  | 'recap_session'
  | 'generate_session_content'
  | 'btw_session'
  | 'branch_session'
  | 'create_worktree_branch'
  | 'handoff_worktree'
  | 'fork_session'
  | 'record_session'
  | 'stream'
  | 'normalize_event';

// 【補足】UI に表示する 1 件の通知。recoverable と sourceRetry があれば「再試行」ボタンで
// 元の操作をやり直せる【推測】。
export interface DaemonSessionNotice {
  id: string;
  severity: DaemonNoticeSeverity;
  category: DaemonNoticeCategory;
  operation?: DaemonNoticeOperation;
  code: string;
  message: string;
  debugMessage?: string;
  recoverable?: boolean;
  sourceRetry?: () => Promise<void>;
  createdAt: number;
}

// 【補足】通知追加時の入力型。id と createdAt を必須から外し（Omit）、任意項目として付け直している
// （`&` は交差型 intersection type で、両方のプロパティを併せ持つ型になる）。省略時は追加側で採番される【推測】。
type AddDaemonSessionNoticeInput = Omit<
  DaemonSessionNotice,
  'id' | 'createdAt'
> & {
  id?: string;
  createdAt?: number;
};

export type AddDaemonSessionNotice = (
  notice: AddDaemonSessionNoticeInput,
) => DaemonSessionNotice;

export interface DaemonModelInfo {
  id: string;
  baseModelId?: string;
  label: string;
  authType?: string;
  contextWindow?: number;
  modalities?: {
    image?: boolean;
    pdf?: boolean;
    audio?: boolean;
    video?: boolean;
  };
  baseUrl?: string;
  envKey?: string;
  isRuntime?: boolean;
  reasoningPreview?: DaemonReasoningControls;
}

export interface DaemonCommandInfo {
  name: string;
  description: string;
  argumentHint?: string;
  autoSubmit?: boolean;
  source?: string;
  altNames?: string[];
  raw: DaemonAvailableCommand;
}

// 【補足】sendPrompt() のオプション。添付（images/files）、再試行、冪等性キー、
// 受理（admission）前後のコールバックなどを指定する。実装は actions.ts。
export interface SendPromptOptions {
  /** Original text declared at the user submission boundary, before host preparation. （ホスト側の加工前、ユーザーが送信した時点の元テキスト） */
  submittedPrompt?: string;
  /** Keep host-initiated commands out of the user's cross-device input history. （ホストが自動発行したコマンドを、端末間で共有されるユーザー入力履歴に残さない） */
  suppressInputHistory?: boolean;
  source?: 'mcp-app';
  optimisticUserMessage?: boolean;
  /**
   * Existing transcript user block the admitted prompt binds to. Needed when
   * `optimisticUserMessage: false` reuses the block a failed attempt already
   * appended, so admission still has a block to bind.
   *
   * 日本語
   * 受理されたプロンプトを結び付ける、既存のトランスクリプト上のユーザーブロック。
   * `optimisticUserMessage: false` で、失敗した前回の試行が追加済みのブロックを再利用する場合に、
   * 受理時に結び付け先のブロックがあるようにするために必要。
   */
  bindBlockId?: string;
  images?: DaemonPromptImage[];
  files?: DaemonPromptFile[];
  inputAnnotations?: DaemonInputAnnotation[];
  /**
   * When true, the daemon strips orphaned user entries from the chat
   * history before re-sending, and skips recording a duplicate user
   * message in the JSONL transcript. Used by Ctrl+Y retry.
   *
   * 日本語
   * true のとき、daemon は再送前にチャット履歴から取り残されたユーザーエントリを取り除き、
   * JSONL トランスクリプトに重複したユーザーメッセージを記録しない。Ctrl+Y による再試行で使う。
   */
  retry?: boolean;
  /** Fired after local validation, immediately before dispatch to the daemon. （ローカル検証の後、daemon へ送り出す直前に呼ばれる） */
  onAdmissionStarted?: () => void;
  /** Caller-generated key used to deduplicate retried prompt admissions. （再試行されたプロンプト受理の重複排除に使う、呼び出し側が生成するキー（冪等性キー）） */
  idempotencyKey?: string;
  /** Client-only revalidation, awaited before every HTTP attempt including recovery. （クライアント側だけの再検証。回復時を含むすべての HTTP 試行の前に await される） */
  beforeDispatch?: (clientId: string | undefined) => void | Promise<void>;
  /**
   * Fired once the daemon has ACCEPTED the prompt (admission), before the turn
   * runs to completion. Lets a caller act on "the prompt reached the session"
   * without waiting for the whole turn — e.g. the scheduled-tasks "run now",
   * which records the run at admission so a long/stalled turn or a closed tab
   * can't lose the record. Carries the daemon's id for the prompt, the key
   * its terminal `turn_complete` / `turn_error` settles under.
   *
   * 日本語
   * daemon がプロンプトを受理（admission）した時点で、ターンが最後まで走り切る前に 1 回呼ばれる。
   * 呼び出し側はターン全体を待たずに「プロンプトがセッションに届いた」ことに反応できる。例えば
   * スケジュールタスクの「今すぐ実行」は受理時点で実行記録を残すので、ターンが長引いたり止まったり、
   * タブが閉じられたりしても記録が失われない。引数には daemon 側のプロンプト ID が入っており、
   * これは終端イベント `turn_complete` / `turn_error` が決着するときのキーでもある。
   */
  onAdmitted?: (admission: { promptId: string }) => void;
}

// 【補足】submitPrompt()（非ブロッキング送信）用のオプション。`extends Omit<...>` で
// SendPromptOptions から一部を除いたものを継承し、送信先 sessionId と中断用の AbortSignal を追加している。
export interface SubmitPromptOptions
  extends Omit<SendPromptOptions, 'beforeDispatch' | 'source' | 'bindBlockId'> {
  sessionId?: string;
  signal?: AbortSignal;
}

export interface PendingPromptActionOptions {
  sessionId?: string;
}

export interface GetTasksActionOptions {
  silent?: boolean;
  /** Also list the sends the daemon reports back to this session. （daemon がこのセッションへ報告してくる送信（サブセッション）も一覧に含める） */
  includeSubSessions?: boolean;
}

// 【補足】mimeType / mediaType / media_type が並んでいるのは、呼び出し元やプロバイダーごとに
// 異なる命名を受け付けるため【推測】。
export interface DaemonPromptImage {
  data: string;
  mimeType?: string;
  mediaType?: string;
  media_type?: string;
}

export interface DaemonPromptFile {
  name: string;
  data?: Blob;
  text?: string;
  mimeType?: string;
  mediaType?: string;
  media_type?: string;
}

export type DaemonTodoStatus = 'pending' | 'in_progress' | 'completed';
export type DaemonTodoPriority = 'low' | 'medium' | 'high';

export interface DaemonTodoItem {
  id: string;
  content: string;
  status: DaemonTodoStatus;
  priority?: DaemonTodoPriority;
  blockedBy?: string[];
}

// 【補足】トランスクリプト上の TODO ツール呼び出しブロックから組み立てた TODO リスト。
// `Extract<T, U>` はユニオン T から U に代入可能なメンバーだけを取り出す型で、ここでは kind が 'tool' のブロック型。
export interface DaemonTodoList {
  blockId: string;
  toolCallId: string;
  title: string;
  status: string;
  planId?: string;
  sourceCallId?: string;
  items: DaemonTodoItem[];
  raw: Extract<DaemonTranscriptBlock, { kind: 'tool' }>;
}

export interface SubmitPromptResult {
  promptId: string;
  removedAfterAbort?: true;
}

export interface DaemonActivePromptState {
  active: boolean | undefined;
  workspaceCwd: string | undefined;
  sessionId: string | undefined;
}

// 【補足】セッションに対する操作の一覧（インターフェース）。実装は daemon/session/actions.ts で、
// DaemonSessionProvider が React コンテキスト経由で UI に公開する。ほとんどが Promise を返す非同期操作。
export interface DaemonSessionActions {
  /**
   * Publish the daemon's authoritative "this session has a prompt in flight"
   * state for the identified session, or `undefined` when it cannot be known
   * (a daemon without `workspace_session_live_state`, or a workspace nothing
   * polls live state for).
   *
   * The event stream alone cannot tell a long silent tool call apart from a
   * finished turn, so without this the pane settles a still-running turn to
   * `idle` after a few seconds of silence and the loading indicator drops
   * mid-turn (#9487). While this reports `true`, silence-based settling is
   * suppressed. A fresh `false` settles a restored prompt, and losing a known
   * `true` settles an observed turn when its terminal event never arrives.
   *
   * 日本語
   * 指定セッションについて「プロンプトが実行中かどうか」という daemon の正式な状態を反映する。
   * 判別できない場合（`workspace_session_live_state` 非対応の daemon や、live state を誰も
   * ポーリングしていないワークスペース）は `undefined` を渡す。
   *
   * イベントストリームだけでは「長く無言のツール呼び出し」と「完了したターン」を区別できないため、
   * これが無いとペインは数秒の無音の後に実行中のターンを `idle` に落とし、ターン途中で読み込み
   * インジケーターが消えてしまう（#9487）。これが `true` を報告している間は無音による決着を抑止する。
   * 新たな `false` は復元されたプロンプトを決着させ、既知の `true` が失われた場合は、終端イベントが
   * 届かなかった観測中のターンを決着させる。
   */
  setDaemonActivePrompt(
    active: boolean | undefined,
    owner?: Pick<DaemonActivePromptState, 'workspaceCwd' | 'sessionId'>,
    backgroundTurn?: DaemonBackgroundTurn,
    requestStartedAt?: number,
  ): void;
  sendPrompt(text: string, options?: SendPromptOptions): Promise<PromptResult>;
  continueSession(options?: { confirmCancellation?: string }): Promise<void>;
  /**
   * Non-blocking prompt submission. POSTs to the daemon and returns
   * immediately with the `promptId`. The daemon queues the prompt in its
   * FIFO if a turn is already running. Use this during streaming to
   * enqueue prompts without waiting for the current turn to complete.
   *
   * 日本語
   * ブロッキングしないプロンプト送信。daemon へ POST し、`promptId` を持ってすぐに戻る。
   * すでにターンが実行中なら daemon は自身の FIFO キューにプロンプトを積む。ストリーミング中に、
   * 現在のターンの完了を待たずにプロンプトを予約するために使う。
   * 【補足】sendPrompt() はターン完了まで待つ（PromptResult を返す）点が異なる。
   */
  submitPrompt(
    text: string,
    options?: SubmitPromptOptions,
  ): Promise<SubmitPromptResult>;
  /**
   * Admission-only dispatch to a session created for a first prompt whose
   * submitter navigated away during creation. The client is not the
   * provider's current session: nothing is written to the transcript store,
   * prompt status, or connection. The turn runs on the daemon after the
   * client detaches; a later loadSession attaches fresh.
   *
   * 日本語
   * 最初のプロンプトのために作成されたセッションへ、受理（admission）だけを行う送信。作成中に
   * 送信者が別画面へ移動してしまったケースで使う。このクライアントはプロバイダーの現在の
   * セッションではないので、トランスクリプトストア・プロンプト状態・接続状態には何も書き込まない。
   * ターンはクライアントが切り離された後も daemon 上で走り、後で loadSession すると改めて接続される。
   */
  sendDetachedPrompt(
    session: DaemonSessionClient,
    text: string,
    options?: Pick<
      SendPromptOptions,
      | 'submittedPrompt'
      | 'suppressInputHistory'
      | 'images'
      | 'files'
      | 'inputAnnotations'
      | 'retry'
      | 'idempotencyKey'
      | 'onAdmissionStarted'
      | 'onAdmitted'
    > & {
      // 【補足】`SendPromptOptions['beforeDispatch']` はインデックスアクセス型で、そのプロパティの型を取り出す。
      /** Extra guard for an operation during detached client recovery. （切り離されたクライアントの回復中に行う操作向けの追加ガード） */
      beforeDetachedDispatch?: SendPromptOptions['beforeDispatch'];
    },
  ): Promise<SubmitPromptResult>;
  cancel(): Promise<void>;
  setModel(modelId: string): Promise<SetModelResult>;
  refreshModels(
    beforeRefresh?: (target: {
      workspaceCwd: string;
      sessionId?: string;
    }) => void | Promise<void>,
    options?: { reloadProviders?: boolean },
  ): Promise<void>;

  setWorkflowMode(requested: boolean): Promise<void>;
  setReasoningEffort(
    value: ReasoningSelection,
    opts?: { persist?: boolean },
  ): Promise<void>;
  setApprovalMode(
    mode: DaemonApprovalMode,
    opts?: { persist?: boolean; planMode?: boolean },
  ): Promise<DaemonApprovalModeResult>;
  respondToPermission(
    requestId: string,
    response: PermissionResponse,
  ): Promise<boolean>;
  respondToGlobalPermission(
    requestId: string,
    response: PermissionResponse,
  ): Promise<boolean>;
  submitPermission(
    requestId: string,
    optionId?: string,
    answers?: Record<string, string>,
  ): Promise<boolean>;
  heartbeat(): Promise<HeartbeatResult | undefined>;
  listSessions(options?: {
    pageSize?: number;
  }): Promise<DaemonSessionSummary[]>;
  loadSession(
    sessionId: string,
    options?: {
      workspaceCwd?: string;
      sessionContext?: DaemonProductSessionContext;
      /** Artifact count from the clicked session's list summary, shown in
       * the header entry before the load response lands. Omit when unknown.
       *
       * 日本語
       * クリックしたセッションの一覧サマリーから取ったアーティファクト件数。読み込み応答が届く前に
       * ヘッダー項目に表示する。不明なら省略する。 */
      artifactCountHint?: number;
      /**
       * Hydrated client returned by restoreWorktreeSession. Ownership moves
       * to this load; the provider consumes its replay instead of loading again.
       *
       * 日本語
       * restoreWorktreeSession が返した、状態復元済み（hydrated）のクライアント。所有権はこの
       * 読み込み処理に移り、プロバイダーは再読み込みせずにそのクライアントの再生内容を使う。
       */
      restoredSession?: DaemonSessionClient;
    },
  ): Promise<void>;
  /**
   * Restore a retained worktree into a hydrated client without binding it to
   * this provider. Pass the result to loadSession, or detach it if navigation
   * never takes ownership.
   *
   * 日本語
   * 保持されている worktree を、このプロバイダーに結び付けずに状態復元済みクライアントとして
   * 復元する。結果は loadSession に渡すか、画面遷移が所有権を取らなかった場合は切り離す（detach）。
   */
  restoreWorktreeSession(
    sessionId: string,
    options: { workspaceCwd: string },
  ): Promise<DaemonSessionClient>;
  /** `memory` replay is reserved for the provider's live-journal repair. （`memory` からの再生は、プロバイダーの live-journal 修復専用） */
  reloadSession(
    signal: AbortSignal,
    options?: { replaySource?: 'configured' | 'memory' },
  ): Promise<void>;
  resumeSession(
    sessionId: string,
    options?: {
      workspaceCwd?: string;
      sessionContext?: DaemonProductSessionContext;
    },
  ): Promise<void>;
  /**
   * Create a daemon session and update local session state. Callers that need
   * transcript/event streaming must follow with `attachSession()`.
   *
   * `options.sessionContext` selects the exact product context. The legacy
   * `options.workspaceCwd` form targets a registered workspace runtime only.
   * Omit both to keep the provider's active context / legacy primary fallback.
   * Standalone creation is not automatically retried; Live creation is not
   * supported.
   *
   * `options.approvalMode` seeds the session's approval mode in the create
   * request itself, so the daemon applies it atomically at spawn instead of
   * requiring a follow-up `setApprovalMode` call.
   * `options.modelServiceId` is a standalone-only atomic create override.
   *
   * `options.sourceType` records immutable creator attribution.
   *
   * `options.keepOnNavigation` is for first-prompt creation: when the user
   * navigates away while the detached create is in flight, return the created
   * client without binding the connection instead of detaching it and
   * throwing, so the caller can still dispatch the submitted prompt.
   * `options.navigationOutcome` reports whether the connection was bound
   * (`bound: false` only on the keepOnNavigation path).
   *
   * 日本語
   * daemon セッションを作成し、ローカルのセッション状態を更新する。トランスクリプトやイベントの
   * ストリーミングが必要な呼び出し側は、続けて `attachSession()` を呼ぶこと。
   *
   * `options.sessionContext` は正確なプロダクトコンテキストを選ぶ。旧来の `options.workspaceCwd`
   * 形式は登録済みワークスペースのランタイムだけを対象にする。どちらも省略すると、プロバイダーの
   * 現在のコンテキスト（または旧来のプライマリへのフォールバック）を使う。standalone の作成は
   * 自動再試行されず、Live の作成はサポートされない。
   *
   * `options.approvalMode` は作成リクエスト自体にセッションの承認モードを含めるので、daemon は
   * 生成時に原子的に適用でき、後から `setApprovalMode` を呼ぶ必要がない。
   * `options.modelServiceId` は standalone 専用の、作成時に原子的に適用される上書き設定。
   *
   * `options.sourceType` は変更不可の作成元帰属情報を記録する。
   *
   * `options.keepOnNavigation` は最初のプロンプトによる作成向け。切り離された作成処理の途中で
   * ユーザーが別画面へ移動した場合、切り離して例外を投げる代わりに、接続を結び付けないまま作成済み
   * クライアントを返す。これにより呼び出し側は送信済みプロンプトを引き続き送り出せる。
   * `options.navigationOutcome` は接続が結び付けられたかどうかを報告する（`bound: false` に
   * なるのは keepOnNavigation の経路だけ）。
   */
  createSession(options?: {
    workspaceCwd?: string;
    getCurrentWorkspaceCwd?: () => string | undefined;
    sessionContext?: DaemonProductSessionContext;
    modelServiceId?: string;
    startupConfig?: CreateSessionRequest['startupConfig'];
    approvalMode?: DaemonApprovalMode;
    sourceType?: string;
    worktree?: { slug?: string };
    branch?: { name: string };
    keepOnNavigation?: boolean;
    navigationOutcome?: { bound: boolean };
    /**
     * Draft generation that started this creation, with a live reader. A
     * later create resets the shared navigation markers, so the bind
     * decision also compares generations: a new draft means the originating
     * submission was superseded even when the view looks session-less again.
     *
     * 日本語
     * この作成を始めたドラフトの世代番号と、その最新値を読む関数。後続の作成は共有のナビゲーション
     * 目印をリセットしてしまうため、結び付けの判断では世代も比較する。新しいドラフトがあるなら、
     * 画面が再びセッション無しに見えていても、元の送信はすでに置き換えられたとみなす。
     */
    sourceVersion?: number;
    getCurrentSourceVersion?: () => number;
  }): Promise<DaemonSession>;
  attachSession(): Promise<void>;
  clearSession(options?: { dropSessionContext?: boolean }): Promise<void>;
  newSession(): Promise<void>;
  releaseSession(sessionId: string): Promise<void>;
  closeSession(): Promise<void>;
  refreshCommands(): Promise<void>;
  getContext(opts?: {
    /** Rethrow transient failures without recording a notice. （一時的な失敗を通知として記録せず、そのまま再 throw する） */
    silent?: boolean;
  }): Promise<DaemonSessionContextStatus>;
  getContextUsage(opts?: {
    detail?: boolean;
    /** Reconcile composer counters after compression, without changing billing usage. （圧縮後に入力欄のカウンターを実態に合わせる。課金用の使用量は変えない） */
    syncCounters?: boolean;
    /** Rethrow transient failures raw instead of recording a notice; for
     * surfaces that re-collect automatically and report failures inline.
     *
     * 日本語
     * 一時的な失敗を通知として記録せず、そのまま再 throw する。自動で再取得し、失敗をその場で
     * 表示する画面向け。 */
    silent?: boolean;
  }): Promise<DaemonSessionContextUsageStatus>;
  renameSession(displayName: string): Promise<SessionMetadataResult>;
  /** Manually bind a GitHub PR to the current session (supplementary registration). （現在のセッションに GitHub PR を手動で紐付ける（補助的な登録）） */
  bindSessionPr(
    pr: Omit<DaemonSessionPrInfo, 'issues'>,
  ): Promise<SessionMetadataResult>;
  recapSession(): Promise<DaemonSessionRecapResult>;
  /**
   * Report a per-turn satisfied/not-satisfied mark to telemetry.
   * Best-effort: with no live session this is a no-op, and failures are
   * logged, never surfaced as notices — the local mark never depends on
   * the outcome.
   *
   * 日本語
   * ターンごとの満足/不満足の評価をテレメトリーへ送る。ベストエフォートで、稼働中のセッションが
   * 無ければ何もしない。失敗はログに残すだけで通知には出さない。ローカルの評価表示は送信結果に
   * 左右されない。
   */
  rateAssistantTurn(promptId: string, rating: 'up' | 'down'): Promise<void>;
  // 【補足】AsyncGenerator を返すメソッドは `for await (const ev of ...)` で逐次イベントを受け取る
  // （ストリーミング生成）。Java の Iterator の非同期版のようなもの。
  generateSessionContent(
    prompt: string,
    opts?: { signal?: AbortSignal },
  ): AsyncGenerator<DaemonSessionGenerationEvent>;
  getRewindSnapshots(opts?: {
    /** Rethrow failures raw instead of recording a notice; for best-effort
     * callers that fall back on their own.
     *
     * 日本語
     * 失敗を通知として記録せず、そのまま再 throw する。自前でフォールバックするベストエフォートの
     * 呼び出し側向け。 */
    silent?: boolean;
  }): Promise<{ snapshots: DaemonRewindSnapshotInfo[] }>;
  rewindSession(
    promptId: string,
    opts?: {
      rewindFiles?: boolean;
      /** Rethrow failures raw instead of recording a notice; for best-effort
       * callers that fall back on their own.
       *
       * 日本語
       * 失敗を通知として記録せず、そのまま再 throw する。自前でフォールバックするベストエフォートの
       * 呼び出し側向け。 */
      silent?: boolean;
    },
  ): Promise<DaemonRewindResult>;
  // 【補足】btw（"by the way"）: 進行中の会話とは別に、横から質問して回答をストリーミングで受け取る機能【推測】。
  btwSessionStream(
    question: string,
    opts?: { signal?: AbortSignal },
  ): AsyncGenerator<{ type: 'answer' | 'done'; answer: string }>;
  /** Legacy JSON action retained for existing daemon-react-sdk consumers. （既存の daemon-react-sdk 利用者のために残している旧来の JSON 版アクション） */
  btwSession(
    question: string,
    opts?: { signal?: AbortSignal },
  ): Promise<DaemonSessionBtwResult>;
  uploadAttachment(
    attachment: DaemonPromptImage | DaemonPromptFile,
    opts?: { signal?: AbortSignal; sessionId?: string },
  ): Promise<DaemonSessionAttachmentReference>;
  readAttachment(attachmentId: string): Promise<DaemonSessionAttachmentData>;
  /** List every attachment currently stored for the session, upload order. （セッションに現在保存されている添付をアップロード順にすべて返す） */
  listAttachments(): Promise<DaemonSessionAttachmentReference[]>;
  removeAttachment(
    attachmentId: string,
    opts?: { sessionId?: string },
  ): Promise<boolean>;
  /**
   * Queue a message typed while a turn is running. Calls without an id support
   * old daemons and are best-effort; calls with a stable `messageId` may reject
   * on an ambiguous transport failure so the caller can reconcile. `content`
   * carries attachment blocks — pre-flight the daemon's
   * `session_attachments` capability before attaching references.
   *
   * 日本語
   * ターン実行中に入力されたメッセージをキューに積む。id 無しの呼び出しは古い daemon 向けで
   * ベストエフォート。安定した `messageId` 付きの呼び出しは、通信失敗で成否が曖昧な場合に reject
   * することがあり、呼び出し側が状態を突き合わせ（reconcile）られる。`content` には添付ブロックを
   * 入れる。添付参照を付ける前に daemon の `session_attachments` 機能（capability）を事前確認すること。
   */
  enqueueMidTurnMessage(
    message: string,
    opts?: {
      signal?: AbortSignal;
      messageId?: string;
      content?: PromptContentBlock[];
      onAdmissionStarted?: () => void;
    },
  ): Promise<DaemonMidTurnMessageResult>;
  removeMidTurnMessage(
    messageId: string,
    opts?: PendingPromptActionOptions,
  ): Promise<DaemonRemoveMidTurnMessageResult>;
  /**
   * Ask the daemon to deliver the queued mid-turn messages now, cutting short
   * a model response that a foreground turn is streaming, unless it has
   * started a tool call.
   * Pre-flight the daemon's `session_mid_turn_send_now` capability: older
   * daemons lack the route.
   *
   * 日本語
   * キューにある mid-turn メッセージを今すぐ届けるよう daemon に依頼する。フォアグラウンドのターンが
   * ストリーミング中のモデル応答は、ツール呼び出しを始めていない限り途中で打ち切られる。
   * daemon の `session_mid_turn_send_now` 機能を事前確認すること（古い daemon にはこのルートが無い）。
   */
  sendMidTurnMessagesNow(
    opts?: PendingPromptActionOptions,
  ): Promise<DaemonSendMidTurnMessagesNowResult>;
  /**
   * Best-effort reconciliation snapshot (queue + delivery-state rings) from the
   * daemon. Resolves `undefined` (never throws/raises a notice) when there
   * is no session or the query fails — callers preserve current state.
   * Pre-flight the
   * `session_mid_turn_message_query` capability before relying on it: older
   * daemons lack the route.
   *
   * 日本語
   * daemon から取得する、ベストエフォートの突き合わせ用スナップショット（キューと配信状態の
   * リングバッファ）。セッションが無い、または問い合わせが失敗した場合は `undefined` で解決し
   * （throw も通知もしない）、呼び出し側は現在の状態を維持する。利用前に
   * `session_mid_turn_message_query` 機能を事前確認すること（古い daemon にはこのルートが無い）。
   */
  getMidTurnMessages(opts?: {
    signal?: AbortSignal;
  }): Promise<DaemonMidTurnMessagesResult | undefined>;
  getPendingPrompts(
    opts?: PendingPromptActionOptions,
  ): Promise<DaemonPendingPromptsResult>;
  removePendingPrompt(
    promptId: string,
    opts?: PendingPromptActionOptions,
  ): Promise<DaemonRemovePendingPromptResult>;
  sendShellCommand(command: string): Promise<DaemonShellCommandResult>;
  getTasks(opts?: GetTasksActionOptions): Promise<DaemonSessionTasksStatus>;
  getTaskRuntime(taskId: string): Promise<DaemonSessionTaskRuntimeStatus>;
  getWorkflowTasks(
    opts?: GetTasksActionOptions,
  ): Promise<DaemonSessionWorkflowTasksStatus>;
  cancelTask(
    taskId: string,
    kind: DaemonSessionCancelableTaskKind,
    source?: 'cron' | 'wakeup',
  ): Promise<{ cancelled: boolean }>;
  controlWorkflowTask(
    taskId: string,
    action: 'pause' | 'resume' | 'retry' | 'rerun' | 'delete-history',
  ): Promise<{
    changed: boolean;
    status?: DaemonSessionWorkflowTaskStatus['status'];
    taskId?: string;
  }>;
  runSavedWorkflow(name: string): Promise<{
    started: boolean;
    status?: DaemonSessionWorkflowTaskStatus['status'];
    taskId?: string;
  }>;
  /**
   * Read one saved workflow definition (script + parsed meta). Resolves to
   * null when the name is unknown or Workflow controls are unavailable.
   *
   * 日本語
   * 保存済みワークフロー定義（スクリプトと解析済みメタ情報）を 1 件読み込む。名前が不明、
   * または Workflow 操作が利用できない場合は null で解決する。
   */
  readSavedWorkflow(
    name: string,
  ): Promise<DaemonSessionSavedWorkflowDetail | null>;
  getGoal(): Promise<GoalStateResponse>;
  controlGoal(request: GoalControlRequest): Promise<GoalStateResponse>;
  /**
   * Install a Goal snapshot obtained outside the session action layer — a
   * workspace-scoped control against the session this connection is attached
   * to — reconciled like any other snapshot. A no-op once the connection has
   * moved to another session.
   *
   * 日本語
   * セッション操作層の外で得た Goal スナップショット（この接続が結び付いているセッションに対する
   * ワークスペース単位の操作の結果）を取り込み、他のスナップショットと同様に突き合わせる。
   * 接続がすでに別セッションへ移っていれば何もしない。
   */
  applyGoalSnapshot(sessionId: string, snapshot: GoalSnapshotV2): void;
  clearGoal(): Promise<{ cleared: boolean; condition?: string }>;
  getStats(): Promise<DaemonSessionStatsStatus>;
  loadArtifacts(): Promise<DaemonSessionArtifactsEnvelope>;
  /**
   * Register an artifact this client knows about — a file a slash command
   * reported it wrote, for example. The store owns identity, so re-registering
   * the same workspace path updates the existing entry instead of duplicating.
   *
   * 日本語
   * このクライアントが把握しているアーティファクト（例: スラッシュコマンドが書き出したと報告した
   * ファイル）を登録する。同一性の管理はストア側が持つので、同じワークスペースパスを再登録すると
   * 重複せずに既存エントリが更新される。
   */
  addArtifact(
    artifact: DaemonSessionArtifactInput,
  ): Promise<DaemonSessionArtifactMutationResult>;
  listSources(): Promise<SessionSourcesResult>;
  upsertSource(source: SessionSourceInput): Promise<SessionSourceUpsertResult>;
  removeSource(sourceId: string): Promise<SessionSourceRemoveResult>;
  branchSession(options?: DaemonBranchSessionRequest): Promise<{
    sessionId: string;
    displayName: string;
    switchStarted: boolean;
    /** False when an initiated switch fails to load or is aborted. （開始した切り替えの読み込みが失敗または中断された場合は false） */
    switchCompleted?: Promise<boolean>;
    sourceWarnings?: string[];
  }>;
  /** "Create branch here" on the session's detached managed worktree. （セッションの detached な管理下 worktree で「ここにブランチを作成」する） */
  createWorktreeBranch(name: string): Promise<DaemonWorktreeBranchResult>;
  /** "Hand off" between the managed worktree and the local checkout. （管理下 worktree とローカルのチェックアウトの間で作業を「引き渡す」） */
  handoffWorktree(
    to: 'local' | 'worktree',
  ): Promise<DaemonWorktreeHandoffResult>;
  forkSession(directive: string): Promise<DaemonForkSessionResult>;
}

// 【補足】React コンテキストで配られる値の型（session-context.ts）。store=トランスクリプトストア、
// connection=接続状態、promptStatus=プロンプト進行状態、actions=操作群。
export interface DaemonSessionContextValue {
  store: DaemonTranscriptStore;
  connection: DaemonConnectionState;
  promptStatus: DaemonPromptStatus;
  actions: DaemonSessionActions;
}

// 【補足】ワークスペース単位のイベントで増えるバージョン番号群。UI は値の変化を useEffect の依存に
// 入れて、メモリ・エージェント・ツール・設定などを再取得するきっかけにする【推測】。
export interface DaemonWorkspaceEventSignals {
  memoryVersion: number;
  agentsVersion: number;
  toolsVersion: number;
  settingsVersion: number;
  skillsVersion: number;
  lastSkillMutation?: DaemonSkillToggleMutation;
  skillMutationsByCwd?: Record<string, DaemonSkillToggleMutation[]>;
  mcpVersion: number;
  extensionsVersion: number;
  artifactsVersion: number;
  sourcesVersion?: number;
  /**
   * Per caller session: how many times a send it made that the daemon
   * reports back started or settled. Re-read its sub-session tasks on change.
   *
   * 日本語
   * 呼び出し元セッションごとに、そのセッションが行った送信について daemon が「開始」または「決着」を
   * 報告してきた回数。値が変わったらそのセッションのサブセッションタスクを読み直す。
   */
  subSessionTaskVersions?: Record<string, number>;
  lastExtensionChange?: {
    status?:
      | 'installed'
      | 'enabled'
      | 'disabled'
      | 'updated'
      | 'uninstalled'
      | 'failed';
    source?: string;
    name?: string;
    version?: string;
    error?: string;
    refreshed: number;
    failed: number;
  };
  initVersion: number;
  authVersion: number;
}

// 【補足】実行中のプロンプト 1 件の内部管理情報（プロバイダー内部用）。controller の AbortController で
// 中断でき、resolve/reject は sendPrompt() が返した Promise を外から決着させるためのもの。
export interface ActivePrompt {
  controller: AbortController;
  promptId?: string;
  replayedTurnEvents?: Map<string, DaemonEvent>;
  resolve?: (result: PromptResult) => void;
  reject?: (error: unknown) => void;
}

export type SettledPrompt =
  | { status: 'resolved'; result: PromptResult }
  | { status: 'rejected'; error: unknown };

// 【補足】進行中のセッション読み込み（load / resume / attach）の管理情報。タイムアウトタイマーや
// 中断シグナル（AbortSignal）と、完了を通知する resolve/reject を保持する。
export interface PendingSessionLoad {
  id: number;
  sessionId: string;
  mode: 'load' | 'resume' | 'attach';
  sessionContext?: DaemonProductSessionContext;
  timeout?: ReturnType<typeof setTimeout>;
  /** SDK timeout for load/resume; `0` disables its timer. （load/resume 用の SDK タイムアウト。`0` でタイマーを無効化） */
  requestTimeoutMs?: number;
  resolve: () => void;
  reject: (error: unknown) => void;
  signal?: AbortSignal;
  replaySource?: 'configured' | 'memory';
  /** Present until the provider takes ownership of this restored client. （プロバイダーがこの復元済みクライアントの所有権を取るまで存在する） */
  restoredSession?: DaemonSessionClient;
  reconcilePromptActivity?: boolean;
}
