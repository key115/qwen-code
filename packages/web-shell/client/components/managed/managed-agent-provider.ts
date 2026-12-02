// 【補足】このファイルの役割: Web Shell の「マネージドエージェント（managed agent）」モードで
// UI とバックエンドの間に立つ抽象インターフェース ManagedAgentProvider と、その周辺の型を定義する。
// - 実装は java-managed-agent-provider.ts の createJavaManagedAgentProvider()（Java 製
//   managed-agent-server の REST/SSE API を呼ぶ）。テストではフェイク実装が使われる。
// - UI 側（use-managed-session.ts, use-managed-chat-controller.ts, ManagedSessionsPage.tsx など）は
//   この型だけに依存するため、通信方式を差し替えても画面コードを変えずに済む。
// - 多くの型は generated/managed-agent-api.ts（OpenAPI から自動生成）の components['schemas'][...] の別名。
// - オプショナルなプロパティ（`actions?`, `tasks?` 等）は「サーバーがその機能を提供する場合だけ存在する」
//   ことを表し、UI は存在チェックで機能の表示/非表示を切り替える（Java の Optional に近い役割）。
import type {
  ManagedExtensionManifest,
  ManagedExtensionPin,
  ManagedExtensionCatalog,
  ManagedExtensionPackageOperation,
  ManagedExtensionSettings,
  ManagedExtensionSnapshot,
  ManagedExtensionSelection,
  ManagedExtensionImportMetadata,
  ManagedExtensionInspection,
  ManagedRuntimeSkillCandidates,
  ManagedRuntimeSkillSnapshot,
  ManagedRuntimeSkillImport,
  ManagedRuntimeSkillOwner,
} from './managed-extension-types';
import type { components } from './generated/managed-agent-api';
import type {
  ManagedMcpManagementCommand,
  ManagedMcpManagementSnapshot,
} from './managed-mcp-management-types';
import type {
  ManagedToolResultReader,
  ManagedWorkspaceArtifactReader,
} from './managed-tool-result-types';
// 【補足】セッションのライフサイクル段階。文字列リテラルのユニオン型（union type）で、
// Java の enum に相当するが実行時には単なる文字列として扱われる。
// created → admitted → runtime_starting → agent_running/tool_running/waiting_runtime → 終端
// （completed / failed / cancelled）という流れ。
export type ManagedAgentSessionPhase =
  | 'created'
  | 'admitted'
  | 'runtime_starting'
  | 'agent_running'
  | 'waiting_runtime'
  | 'tool_running'
  | 'cancelling'
  | 'completed'
  | 'failed'
  | 'cancelled';

// 【補足】まだ開始前（created）でも終端状態でもなければ「実行中」とみなす。
// ManagedSessionProgress.tsx や ManagedChildSessionView.tsx の進行表示で使われる。
export function isManagedSessionRunning(
  phase: ManagedAgentSessionPhase,
): boolean {
  return !['created', 'completed', 'failed', 'cancelled'].includes(phase);
}

export type ManagedAgentRuntimeState =
  | 'unknown'
  | 'starting'
  | 'ready'
  | 'failed';

// 【補足】ツール実行の権限ルール。allow=自動許可、ask=毎回確認、deny=拒否 のパターン文字列のリスト。
export interface ManagedPermissionRules {
  readonly allow: readonly string[];
  readonly ask: readonly string[];
  readonly deny: readonly string[];
}

// 【補足】承認モード。default=都度確認、auto-edit=編集系は自動承認、yolo=すべて自動承認。
// auto は SDK の権限モード語彙（client/constants/approvalModes.ts）にある自動判定モードで、
// セッション作成時には指定できず作成後にのみ選べる（java-managed-agent-provider.ts で拒否される）。
export type ManagedApprovalMode = 'default' | 'auto-edit' | 'auto' | 'yolo';
export type ManagedInputBlock = components['schemas']['InputBlock'];
export type ManagedSessionSkills =
  components['schemas']['WebShellSessionSkills'];
export type ManagedSessionMcp = components['schemas']['PublicMcpCatalog'];
// 【補足】ファイルの所在指定は「sessionId だけ」か「workspaceId + cwdRelative」のどちらか一方。
// `?: never` を使うと、もう片方のフィールドを同時に指定した場合にコンパイルエラーになる
// （TypeScript で排他的な引数を表現する定番テクニック）。
export type ManagedWorkspaceFileLocator =
  | { sessionId: string; workspaceId?: never; cwdRelative?: never }
  | { sessionId?: never; workspaceId: string; cwdRelative: string };

// 【補足】生成スキーマから所在指定の 3 フィールドを Omit で除き、上の排他的な Locator と
// 交差型（&）で合成している。これで所在指定の組み合わせを型で強制できる。
export type ManagedWorkspaceFileQueryRequest = ManagedWorkspaceFileLocator &
  Omit<
    components['schemas']['WebShellWorkspaceFileQueryRequest'],
    'sessionId' | 'workspaceId' | 'cwdRelative'
  >;

export type ManagedWorkspaceFileReadRequest = ManagedWorkspaceFileLocator &
  Omit<
    components['schemas']['WebShellWorkspaceFileReadRequest'],
    'sessionId' | 'workspaceId' | 'cwdRelative'
  >;

export type ManagedWorkspaceFileUploadRequest = ManagedWorkspaceFileLocator & {
  path: string;
  expectedScopeRevision: string;
  uploadId: string;
};

// 【補足】ターミナル接続用の短命チケット。WebSocket 接続時の認証に使う（ManagedTerminalPanel.tsx）。
export interface ManagedAgentTerminalTicket {
  ticket: string;
  expiresInSeconds: number;
}

export interface ManagedAgentTerminalProvider {
  ticket(
    sessionId: string,
    terminalId: string,
    options: ManagedAgentRequestOptions,
  ): Promise<ManagedAgentTerminalTicket>;
  webSocketUrl(sessionId: string, terminalId: string): string;
}

// 【補足】型ガード（type guard）。戻り値型 `value is X` により、true を返した後の分岐では
// コンパイラが value を ManagedApprovalMode として扱う。サーバー応答や保存値の検証に使う。
export function isManagedApprovalMode(
  value: unknown,
): value is ManagedApprovalMode {
  return (
    value === 'default' ||
    value === 'auto-edit' ||
    value === 'auto' ||
    value === 'yolo'
  );
}

// 【補足】セッション作成時の初期モードとしては 'auto' を受け付けない（Exclude で型からも除外）。
export function isManagedInitialApprovalMode(
  value: unknown,
): value is Exclude<ManagedApprovalMode, 'auto'> {
  return isManagedApprovalMode(value) && value !== 'auto';
}

// 【補足】2 つの権限ルールが順序も含めて完全一致するか判定する。undefined は空配列扱い。
// use-managed-approval-change.ts と ManagedPermissionRulesDialog.tsx で「変更があるか」の判定に使う。
export function managedPermissionRulesEqual(
  left: ManagedPermissionRules | undefined,
  right: ManagedPermissionRules | undefined,
): boolean {
  return (['allow', 'ask', 'deny'] as const).every((kind) => {
    const a = left?.[kind] ?? [];
    const b = right?.[kind] ?? [];
    return a.length === b.length && a.every((rule, index) => rule === b[index]);
  });
}

export type ManagedSessionSkill = components['schemas']['SessionCreationSkill'];
export type ManagedDiagnosticContextUsage =
  components['schemas']['ManagedDiagnosticContextUsage'];
export type ManagedDiagnosticStats =
  components['schemas']['ManagedDiagnosticStats'];
export type ManagedDiagnosticResources =
  components['schemas']['ManagedDiagnosticResources'];
export type ManagedDiagnosticAgentTrace =
  components['schemas']['ManagedDiagnosticAgentTrace'];

// 【補足】診断パネル（ManagedDiagnosticsPanel.tsx）が使う読み取り専用 API 群。
// コンテキスト使用量、統計、リソース、エージェントトレースを取得する。末尾 `?` のメソッドは任意実装。
export interface ManagedDiagnosticsProvider {
  getActivityStatistics?(
    sessionId: string,
    options: ManagedAgentRequestOptions,
  ): Promise<components['schemas']['ManagedDiagnosticActivityStats']>;
  listActivity?(
    sessionId: string,
    options: ManagedAgentRequestOptions & {
      kind: 'tools' | 'files' | 'skills';
      cursor?: string;
      limit?: number;
    },
  ): Promise<components['schemas']['ManagedDiagnosticActivityPage']>;
  getContextUsage(
    sessionId: string,
    options: ManagedAgentRequestOptions,
  ): Promise<ManagedDiagnosticContextUsage>;
  getStatistics(
    sessionId: string,
    options: ManagedAgentRequestOptions,
  ): Promise<ManagedDiagnosticStats>;
  getResources(
    sessionId: string,
    options: ManagedAgentRequestOptions,
  ): Promise<ManagedDiagnosticResources>;
  listAgentTrace(
    sessionId: string,
    options: ManagedAgentRequestOptions & { cursor?: string; limit?: number },
  ): Promise<ManagedDiagnosticAgentTrace>;
}
export type ManagedSessionRecovery = components['schemas']['SessionRecovery'];
export type ManagedTurnCancelOperation =
  components['schemas']['WebShellCommandOperation'];

export interface ManagedModelPreset {
  agentId: string;
  label: string;
  modelId?: string;
}

export interface ManagedSessionOptions {
  approvalMode: ManagedApprovalMode;
  availableApprovalModes: ManagedApprovalMode[];
  planModeSupported?: boolean;
  inputAttachments?: boolean;
  skillsSupported?: boolean;
  modelSelectionSupported?: boolean;
}

// 【補足】approvalRevision は楽観的排他制御（optimistic concurrency）用のリビジョン番号。
// 変更要求時に expectedRevision として送り、サーバー側で競合を検出する。
export interface ManagedSessionApproval extends ManagedSessionOptions {
  approvalRevision: number;
  supported: boolean;
  planMode?: boolean;
  liveSupported?: boolean;
  permissionRulesSupported?: boolean;
  permissionRules?: ManagedPermissionRules;
}

export interface ManagedApprovalChangeResult {
  sessionId: string;
  approvalMode: ManagedApprovalMode;
  approvalRevision: number;
  replayed: boolean;
  planMode?: boolean;
  permissionRules?: ManagedPermissionRules;
}

// 【補足】現在のモデルと、入力トークン数・コンテキストウィンドウ長の観測値（使用率表示用）。
export interface ManagedModelContext {
  modelId: string;
  inputTokens?: number;
  contextWindowSize?: number;
  observedAt: number;
}

export interface ManagedModelSelection {
  modelId?: string;
  revision: number;
}

export interface ManagedSessionModels {
  models: { modelId: string; label: string }[];
  modelSelection: ManagedModelSelection;
  supported: boolean;
}

export interface ManagedModelChangeResult {
  sessionId: string;
  modelSelection: ManagedModelSelection;
  replayed: boolean;
}

// 【補足】セッションのライフサイクル操作。Kind はサーバーへ非同期操作として送る種類、
// Action は UI 上のアクション（unarchive や close→archive の連続操作を含む）。
export type ManagedLifecycleKind = 'close' | 'archive' | 'delete';
export type ManagedLifecycleAction =
  | ManagedLifecycleKind
  | 'unarchive'
  | 'close_archive';
export type ManagedLifecycleOperation =
  components['schemas']['WebShellCommandOperation'];
export type ManagedExportPage = components['schemas']['WebShellExportPage'];
export type ManagedExportItem = components['schemas']['WebShellItem'];

export type ManagedSessionWorktree =
  components['schemas']['WebShellSessionWorktree'];
export type ManagedSessionWorktreeOptions =
  components['schemas']['WebShellSessionWorktreeOptions'];

// 【補足】セッション一覧・詳細で返されるセッションの要約。phase/runtimeState が進行状況、
// capabilities がそのセッションで UI が使ってよい機能のフラグ集合（サーバーが決める）。
export interface ManagedAgentSessionSummary {
  sessionId: string;
  agentId?: string;
  worktree?: ManagedSessionWorktree | null;
  approvalMode?: ManagedApprovalMode;
  initialApprovalMode?: ManagedApprovalMode;
  approvalRevision?: number;
  planMode?: boolean;
  planModeSupported?: boolean;
  modelContext?: ManagedModelContext;
  modelSelection?: ManagedModelSelection;
  compactionRevision?: number;
  contextCompressionOperationId?: string;
  lifecycleStatus?: string;
  lastSequence?: number;
  lifecycleOperation?: components['schemas']['WebShellLifecycleOperation'];
  activeTurnId?: string;
  title: string;
  workspace?: {
    workspaceId: string;
    cwdRelative: string;
    contextRevision?: number;
    state?: 'ready' | 'changing' | 'recovery_blocked';
  };
  createdAt: number;
  admittedAt: number;
  updatedAt: number;
  phase: ManagedAgentSessionPhase;
  runtimeReady: boolean;
  runtimeState: ManagedAgentRuntimeState;
  capabilities: {
    canSend: boolean;
    canCancel: boolean;
    canRename?: boolean;
    sessionClose?: boolean;
    sessionArchive?: boolean;
    sessionUnarchive?: boolean;
    sessionDelete?: boolean;
    actions?: boolean;
    childAgents?: boolean;
    tasks?: boolean;
    diagnostics?: boolean;
    artifacts?: boolean;
    /** The caller may submit later Turns to this Workspace-bound Session. （呼び出し元はこのワークスペース紐付きセッションに後続のターンを送信できる） */
    workspaceTurns?: boolean;
    modelChange?: boolean;
    contextCompression?: boolean;
    approvalModeChange?: boolean;
    inputAttachments?: boolean;
    btw?: boolean;
    recap?: boolean;
    terminal?: boolean | null;
    clientFiles?: boolean;
  };
  failure?: { code: string; message: string };
  recovery?: ManagedSessionRecovery;
}

// 【補足】SSE（Server-Sent Events）ストリームで届くイベントの種類。
// assistant_delta はストリーミング中の回答の差分、tool_* はツール呼び出しの進行、
// stream_gap はサーバー側でイベントが欠落したことを示し、クライアントは再同期が必要になる。
export type ManagedAgentSessionEventType =
  | 'accepted'
  | 'runtime_starting'
  | 'runtime_ready'
  | 'runtime_failed'
  | 'runtime_released'
  | 'agent_started'
  | 'assistant_thought'
  | 'assistant_delta'
  | 'tool_requested'
  | 'tool_started'
  | 'tool_completed'
  | 'tool_result_updated'
  | 'completed'
  | 'failed'
  | 'cancelling'
  | 'cancelled'
  | 'action_updated'
  | 'context_changed'
  | 'stream_gap';

export interface ManagedAgentSessionEvent {
  id: number;
  at: number;
  type: ManagedAgentSessionEventType;
  sessionId: string;
  turnId: string;
  data?: unknown;
  /**
   * Projected from a materialized Item rather than a raw event. The
   * server can retract its items (reconciliation), after which these
   * projections must not survive a resync.
   *
   * 日本語
   * 生のイベントではなく、確定済みのアイテム（Item）から投影（projection）して作ったイベント。
   * サーバーは整合処理（reconciliation）でアイテムを取り消すことがあるため、
   * 再同期（resync）時にはこの投影イベントを残してはならない。
   */
  assembledFromItem?: boolean;
}

// 【補足】過去ログ（トランスクリプト）の 1 ページ。olderCursor でさらに古いページを取得し、
// lastEventId を SSE 購読の再開位置（Last-Event-ID）に使う。
export interface ManagedAgentSessionTranscript {
  events: ManagedAgentSessionEvent[];
  olderCursor?: string;
  lastEventId: number;
  history?: 'items';
}

export interface ManagedAgentTurnAdmission {
  sessionId: string;
  turnId: string;
}

// 【補足】全リクエスト共通のオプション。clientId はブラウザタブの識別子、
// signal は中断シグナル（AbortSignal）で、画面遷移時などに通信をキャンセルするために渡す。
export interface ManagedAgentRequestOptions {
  clientId: string;
  signal?: AbortSignal;
}

// 【補足】状態を変更するコマンド系 API は冪等キー（idempotencyKey）を必須にする。
// 通信失敗で再送しても、サーバーは同じキーの要求を二重実行しない。
export interface ManagedAgentCommandOptions extends ManagedAgentRequestOptions {
  idempotencyKey: string;
}

export interface ManagedAgentOperationAdmission {
  readonly sessionId: string;
  readonly operationId: string;
  readonly turnId?: string;
}

export interface ManagedAgentOperationSettlement
  extends ManagedAgentOperationAdmission {
  readonly status: components['schemas']['WebShellOperation']['status'];
}

// 【補足】非同期操作の進捗を呼び出し側へ通知するコールバック。受理時（onAccepted）と
// 確定時（onSettlement）に呼ばれる。actions.respond() のオプションとして渡される。
export interface ManagedAgentOperationObserver {
  readonly onAccepted?: (admission: ManagedAgentOperationAdmission) => void;
  readonly onSettlement?: (settlement: ManagedAgentOperationSettlement) => void;
}

export type ManagedContextCompressionOperation =
  components['schemas']['WebShellContextCompressionOperation'];
export type ManagedTask = components['schemas']['WebShellTask'];
export type ManagedTaskPage = components['schemas']['WebShellTaskPage'];
export type ManagedTaskEvent = components['schemas']['WebShellTaskEvent'];
export type ManagedTaskEventPage =
  components['schemas']['WebShellTaskEventPage'];
export type ManagedTaskCancelOperation =
  components['schemas']['WebShellCommandOperation'] & { type: 'task_cancel' };

export type ManagedRuntimeNode = components['schemas']['WebShellRuntimeNode'];

export type ManagedWorkspaceDirectory =
  components['schemas']['WebShellWorkspaceDirectory'];

export type ManagedWorkspaceCreateOperation =
  components['schemas']['WebShellWorkspaceCreateOperation'];

// 【補足】リモートのランタイムノード上のディレクトリをワークスペースとして登録する API
// （RemoteWorkspaceRegistration.tsx から使用）。create は非同期操作を返し、query で完了を確認する。
export interface ManagedWorkspaceRegistration {
  listNodes(
    options: ManagedAgentRequestOptions,
  ): Promise<components['schemas']['WebShellRuntimeNodePage']>;
  checkDirectory(
    request: components['schemas']['WebShellWorkspaceDirectoryRequest'],
    options: ManagedAgentRequestOptions,
  ): Promise<ManagedWorkspaceDirectory>;
  create(
    request: Omit<
      components['schemas']['WebShellWorkspaceRegisterRequest'],
      'idempotencyKey' | 'requestId'
    >,
    options: ManagedAgentCommandOptions,
  ): Promise<ManagedWorkspaceCreateOperation>;
  query(
    operationId: string,
    options: ManagedAgentRequestOptions,
  ): Promise<ManagedWorkspaceCreateOperation>;
}

// 【補足】ユーザーの応答待ちアクション（権限確認・質問）の共通識別情報。
// inputRevision/policyRevision は応答時にサーバーが「古い画面からの応答」を弾くために使う。
interface ManagedAgentActionIdentity {
  actionId: string;
  sessionId: string;
  /** Public Turn ID; absent when the Turn could not be resolved. （公開ターン ID。ターンを特定できなかった場合は存在しない） */
  turnId?: string;
  functionCallId: string;
  toolName: string;
  inputRevision: number;
  policyRevision: string;
  createdAt?: number;
  expiresAt: number;
}

export interface ManagedAgentPendingPermissionAction
  extends ManagedAgentActionIdentity {
  kind?: 'permission';
  options: Array<{ id: string; label: string }>;
  inputPreview?: components['schemas']['WebShellActionInputPreview'];
}

export interface ManagedAgentPendingQuestionAction
  extends ManagedAgentActionIdentity {
  kind: 'question';
  questions: components['schemas']['WebShellActionQuestion'][];
}

// 【補足】判別可能なユニオン（discriminated union）。kind === 'question' で質問アクションに絞り込める。
// 権限アクションは歴史的経緯で kind が省略されうる（kind?: 'permission'）。
export type ManagedAgentPendingAction =
  | ManagedAgentPendingPermissionAction
  | ManagedAgentPendingQuestionAction;

export type ManagedAgentQuestionAnswer =
  components['schemas']['WebShellQuestionAnswer'];

export interface ManagedAgentQuestionResponse {
  kind: 'question';
  answers: ManagedAgentQuestionAnswer[];
}

// 【補足】権限アクションへの応答は選択肢 ID の文字列、質問アクションへの応答は回答オブジェクト。
export type ManagedAgentActionResponse = string | ManagedAgentQuestionResponse;

// 【補足】マネージドエージェント機能の中核インターフェース。
// - 必須メソッド: listSessions / getSession / getTranscript / createSession / submitPrompt /
//   cancel / subscribeEvents / queryCancelOperation と storageKey・canCancel。
// - `readonly xxx?: {...}` のサブ API はサーバーが対応している場合だけ存在する機能群。
// - `import('./...').Type` は型だけを遅延参照するインライン import 型で、実行時の import は発生しない。
export interface ManagedAgentProvider {
  readonly sideQueries?: import('./managed-side-query-types').ManagedSideQueriesProvider;
  readonly diagnostics?: ManagedDiagnosticsProvider;
  readonly userMessages?: {
    query(
      sessionId: string,
      options: ManagedAgentRequestOptions,
    ): Promise<
      import('./use-managed-user-messages').ManagedUserMessageSnapshot
    >;
    command(
      sessionId: string,
      command: import('./use-managed-user-messages').ManagedUserMessageCommand,
      options: { idempotencyKey: string; signal?: AbortSignal },
    ): Promise<
      import('./use-managed-user-messages').ManagedUserMessageSnapshot
    >;
  };

  readonly lifecycle?: {
    submit(
      kind: ManagedLifecycleKind,
      sessionId: string,
      options: ManagedAgentCommandOptions,
    ): Promise<ManagedLifecycleOperation>;
    unarchive(
      sessionId: string,
      options: ManagedAgentCommandOptions,
    ): Promise<ManagedAgentSessionSummary>;
    query(
      sessionId: string,
      operationId: string,
      options: ManagedAgentRequestOptions,
    ): Promise<ManagedLifecycleOperation>;
  };
  exportSnapshot?(
    sessionId: string,
    options: ManagedAgentRequestOptions & { cursor?: string },
  ): Promise<ManagedExportPage>;
  readonly exportConsistency?: 'live';
  // 【補足】storageKey は localStorage 等に保存する際の名前空間キー（サーバーごとに区別するため）。
  readonly storageKey: string;
  readonly canCancel: boolean;
  /** Present when the provider can filter the complete Session history by title. （プロバイダーがセッション履歴全体をタイトルで絞り込める場合に存在する） */
  readonly titleSearch?: boolean;
  readonly recovery?: {
    query(
      sessionId: string,
      options: ManagedAgentRequestOptions,
    ): Promise<ManagedSessionRecovery>;
    recheck(
      sessionId: string,
      turnId: string,
      options: ManagedAgentRequestOptions,
    ): Promise<ManagedSessionRecovery>;
  };
  queryCancelOperation(
    sessionId: string,
    operationId: string,
    options: ManagedAgentRequestOptions,
  ): Promise<ManagedTurnCancelOperation>;
  readonly skills?: {
    list(
      sessionId: string,
      options: ManagedAgentRequestOptions,
    ): Promise<ManagedSessionSkills>;
  };
  readonly mcp?: {
    list(
      sessionId: string,
      options: ManagedAgentRequestOptions,
    ): Promise<ManagedSessionMcp>;
  };
  /**
   * The authenticated transport for the client filesystem bridge. The browser
   * entry is gated on the deployment's client-files capability; this transport
   * is the pipe the bridge drives once the entry is shown.
   *
   * 日本語
   * クライアントファイルシステムブリッジ用の認証付き通信手段（transport）。ブラウザ上の入口は
   * デプロイ環境の client-files 機能フラグで表示が制御され、この transport は入口が表示された後に
   * ブリッジが使う経路となる。
   */
  readonly clientFiles?: {
    transport(): {
      baseUrl: string;
      fetch: import('../../local-files/managed-client-files-bridge.js').ManagedFetch;
    };
  };
  // 【補足】拡張機能（extension）の管理 API。ワークスペース単位のカタログ取得・パッケージ公開/取込・
  // 設定保存と、セッション単位の適用（apply）/再開（resume）を扱う。
  // ManagedExtensionsManagerPage.tsx と managed-extension-install.ts から使われる。
  readonly extensions?: {
    readonly storageScope?: string;
    list(
      workspaceId: string,
      options: ManagedAgentRequestOptions,
    ): Promise<ManagedExtensionCatalog>;
    publish(
      workspaceId: string,
      extensionId: string | undefined,
      packageDigest: string,
      manifest: ManagedExtensionManifest,
      archive: Blob,
      options: ManagedAgentCommandOptions,
    ): Promise<ManagedExtensionPackageOperation>;
    importPackage?(
      workspaceId: string,
      extensionId: string | undefined,
      metadata: ManagedExtensionImportMetadata,
      source: Blob,
      options: ManagedAgentCommandOptions,
    ): Promise<ManagedExtensionPackageOperation>;
    previewPackage?(
      workspaceId: string,
      metadata: ManagedExtensionImportMetadata,
      source: Blob,
      options: ManagedAgentRequestOptions,
    ): Promise<ManagedExtensionInspection>;
    runtimeSkillCandidates?(
      sessionId: string,
      options: ManagedAgentRequestOptions,
    ): Promise<ManagedRuntimeSkillCandidates>;
    runtimeSkillSnapshot?(
      sessionId: string,
      input: {
        owner: ManagedRuntimeSkillOwner;
        path: string;
        digest: string;
        target: ManagedExtensionImportMetadata['target'];
      },
      options: ManagedAgentRequestOptions,
    ): Promise<ManagedRuntimeSkillSnapshot>;
    importRuntimeSkill?(
      sessionId: string,
      input: ManagedRuntimeSkillImport & { extensionId?: string },
      options: ManagedAgentCommandOptions,
    ): Promise<ManagedExtensionPackageOperation>;
    inspect?(
      workspaceId: string,
      pin: ManagedExtensionPin,
      options: ManagedAgentRequestOptions,
    ): Promise<ManagedExtensionInspection>;
    lookupPackageOperation?(
      workspaceId: string,
      kind: 'publish' | 'settings',
      idempotencyKey: string,
      options: ManagedAgentRequestOptions,
    ): Promise<ManagedExtensionPackageOperation>;
    lookupApplyOperation?(
      sessionId: string,
      idempotencyKey: string,
      options: ManagedAgentRequestOptions,
    ): Promise<ManagedExtensionSnapshot>;
    settings(
      workspaceId: string,
      extensionId: string,
      options: ManagedAgentRequestOptions,
    ): Promise<ManagedExtensionSettings>;
    saveSettings(
      workspaceId: string,
      extensionId: string,
      expectedRevision: number,
      values: Record<string, string>,
      options: ManagedAgentCommandOptions,
    ): Promise<ManagedExtensionPackageOperation>;
    query(
      sessionId: string,
      options: ManagedAgentRequestOptions,
    ): Promise<ManagedExtensionSnapshot>;
    apply(
      sessionId: string,
      selection: ManagedExtensionSelection,
      options: ManagedAgentCommandOptions,
    ): Promise<ManagedExtensionSnapshot>;
    operation(
      sessionId: string,
      operationId: string,
      options: ManagedAgentRequestOptions,
    ): Promise<ManagedExtensionSnapshot>;
    resume(
      sessionId: string,
      operationId: string,
      recoverPrevious: boolean,
      options: ManagedAgentRequestOptions,
    ): Promise<ManagedExtensionSnapshot>;
    package(
      workspaceId: string,
      pin: ManagedExtensionPin,
      options: ManagedAgentRequestOptions,
    ): Promise<ManagedExtensionCatalog['extensions'][number]>;
  };
  readonly mcpManagement?: {
    /** Explicit tenant/actor namespace for pending commands saved in this tab. （このタブに保存する保留中コマンド用の、テナント/操作者を明示する名前空間） */
    readonly storageScope?: string;
    query(
      sessionId: string,
      options: ManagedAgentRequestOptions,
    ): Promise<ManagedMcpManagementSnapshot>;
    submit(
      sessionId: string,
      command: ManagedMcpManagementCommand,
      options: ManagedAgentCommandOptions & { requestId: string },
    ): Promise<ManagedMcpManagementSnapshot>;
    operation(
      sessionId: string,
      operationId: string,
      options: ManagedAgentRequestOptions,
    ): Promise<ManagedMcpManagementSnapshot>;
  };
  /** Present when the provider can serve Hosted Actions. （プロバイダーがホスト型アクション（権限確認・質問）を提供できる場合に存在する） */
  readonly actions?: {
    listPending(
      sessionId: string,
      options: ManagedAgentRequestOptions & { includeChildren?: boolean },
    ): Promise<ManagedAgentPendingAction[]>;
    respond(
      action: ManagedAgentPendingAction,
      response: ManagedAgentActionResponse,
      options: ManagedAgentCommandOptions & ManagedAgentOperationObserver,
    ): Promise<void>;
  };
  readonly toolResults?: ManagedToolResultReader;
  /** Present when the provider can list a Workspace's artifacts across Sessions. （ワークスペースの成果物をセッション横断で一覧できる場合に存在する） */
  readonly workspaceArtifacts?: ManagedWorkspaceArtifactReader;
  readonly terminal?: ManagedAgentTerminalProvider;
  readonly toolDetails?: {
    get(
      sessionId: string,
      itemId: string,
      options: ManagedAgentRequestOptions,
    ): Promise<components['schemas']['WebShellToolDetails']>;
  };
  readonly tasks?: {
    list(
      sessionId: string,
      options: ManagedAgentRequestOptions & { cursor?: string; limit?: number },
    ): Promise<ManagedTaskPage>;
    get(
      sessionId: string,
      taskId: string,
      options: ManagedAgentRequestOptions,
    ): Promise<ManagedTask>;
    listEvents(
      sessionId: string,
      taskId: string,
      options: ManagedAgentRequestOptions & { after?: string; limit?: number },
    ): Promise<ManagedTaskEventPage>;
    readonly cancel?: {
      submit(
        sessionId: string,
        taskId: string,
        options: ManagedAgentCommandOptions,
      ): Promise<ManagedTaskCancelOperation>;
      query(
        sessionId: string,
        taskId: string,
        operationId: string,
        options: ManagedAgentRequestOptions,
      ): Promise<ManagedTaskCancelOperation>;
    };
  };
  readonly contextCompression?: {
    submit(
      sessionId: string,
      request: { expectedCompactionRevision: number },
      options: ManagedAgentCommandOptions,
    ): Promise<ManagedContextCompressionOperation>;
    query(
      sessionId: string,
      operationId: string,
      options: ManagedAgentRequestOptions,
    ): Promise<ManagedContextCompressionOperation>;
  };
  readonly approvalChange?: {
    queryOptions(
      sessionId: string,
      options: ManagedAgentRequestOptions,
    ): Promise<ManagedSessionApproval>;
    submit(
      sessionId: string,
      request: {
        approvalMode: ManagedApprovalMode;
        expectedRevision: number;
        planMode?: boolean;
        permissionRules?: ManagedPermissionRules;
      },
      options: ManagedAgentCommandOptions & { requestId: string },
    ): Promise<ManagedApprovalChangeResult>;
  };
  readonly modelChange?: {
    queryOptions(
      sessionId: string,
      options: ManagedAgentRequestOptions,
    ): Promise<ManagedSessionModels>;
    submit(
      sessionId: string,
      request: { modelId: string; expectedRevision: number },
      options: ManagedAgentCommandOptions,
    ): Promise<ManagedModelChangeResult>;
  };
  readonly workspaceFiles?: {
    query(
      request: ManagedWorkspaceFileQueryRequest,
      options: ManagedAgentRequestOptions,
    ): Promise<components['schemas']['WebShellWorkspaceFilePage']>;
    read(
      request: ManagedWorkspaceFileReadRequest,
      options: ManagedAgentRequestOptions,
    ): Promise<components['schemas']['WebShellWorkspaceFileSnapshot']>;
    upload?(
      request: ManagedWorkspaceFileUploadRequest,
      data: Blob,
      options: ManagedAgentRequestOptions,
    ): Promise<components['schemas']['WebShellWorkspaceFileUploadResult']>;
    queryUpload?(
      uploadId: string,
      options: ManagedAgentRequestOptions,
    ): Promise<components['schemas']['WebShellWorkspaceFileUploadStatus']>;
  };
  // 【補足】ワークスペースに紐付いたセッションを作るための API 群。createEmpty は空のセッション、
  // createSession は最初のプロンプト（text）付きでセッションを作成する。
  readonly workspaceBinding?: {
    readonly agentId: string;
    readonly registration?: ManagedWorkspaceRegistration;
    /** Host-published models and legacy AgentDefinition presets for new Sessions. （新規セッション用にホストが公開するモデルと、旧来の AgentDefinition プリセット） */
    readonly modelPresets?: readonly ManagedModelPreset[];
    list(
      options: ManagedAgentRequestOptions & { cursor?: string; limit?: number },
    ): Promise<{
      data: ManagedAgentWorkspace[];
      defaultWorkspace?: ManagedAgentWorkspace | null;
      nextCursor?: string;
      supported: boolean;
      canCreateWorkspace?: boolean;
      canSelectDirectory?: boolean;
      canImportLocalDirectory?: boolean;
      supportsApprovalModeSelection?: boolean;
      artifactLibrary?: boolean;
    }>;
    get(
      workspaceId: string,
      options: ManagedAgentRequestOptions,
    ): Promise<ManagedAgentWorkspace>;
    createWorkspace?(
      request: {
        displayName: string;
        sourceWorkspaceId?: string;
        cwdRelative?: string;
        localPath?: string;
      },
      options: ManagedAgentCommandOptions,
    ): Promise<ManagedAgentWorkspace>;
    directories?(
      request:
        | { workspaceId: string; cwdRelative: string; localPath?: never }
        | { localPath: string; workspaceId?: never; cwdRelative?: never },
      options: ManagedAgentRequestOptions,
    ): Promise<components['schemas']['WebShellWorkspaceDirectoryPage']>;
    getSessionOptions?(
      agentId: string,
      options: ManagedAgentRequestOptions,
    ): Promise<ManagedSessionOptions>;
    createEmpty(
      request: {
        agentId: string;
        modelId?: string;
        memoryStoreId?: string;
        workspaceId: string;
        cwdRelative: string;
        approvalMode?: ManagedApprovalMode;
        planMode?: boolean;
        skills?: ManagedSessionSkill[];
        extensionPins?: ManagedExtensionPin[];
        worktree?: { baseRef?: string };
      },
      options: ManagedAgentCommandOptions,
    ): Promise<{ sessionId: string }>;
    createSession?(
      request: {
        agentId: string;
        modelId?: string;
        memoryStoreId?: string;
        workspaceId: string;
        cwdRelative: string;
        text: string;
        input?: ManagedInputBlock[];
        approvalMode?: ManagedApprovalMode;
        planMode?: boolean;
        skills?: ManagedSessionSkill[];
        extensionPins?: ManagedExtensionPin[];
        worktree?: { baseRef?: string };
      },
      options: ManagedAgentCommandOptions,
    ): Promise<{ sessionId: string }>;
  };
  readonly sessionWorktrees?: {
    options(
      request: { workspaceId: string; cwdRelative: string; baseRef?: string },
      options: ManagedAgentRequestOptions,
    ): Promise<ManagedSessionWorktreeOptions>;
    list(
      workspaceId: string,
      options: ManagedAgentRequestOptions,
    ): Promise<{ data: ManagedSessionWorktree[] }>;
    inspect(
      workspaceId: string,
      worktreeId: string,
      options: ManagedAgentRequestOptions,
    ): Promise<components['schemas']['WebShellSessionWorktreeInspection']>;
    cleanup(
      workspaceId: string,
      worktreeId: string,
      options: ManagedAgentCommandOptions,
    ): Promise<ManagedSessionWorktree>;
  };
  listSessions(
    options: ManagedAgentRequestOptions & {
      archiveState?: 'unarchived' | 'archived' | 'all';
      titleQuery?: string;
      limit?: number;
      cursor?: string;
    },
  ): Promise<{
    sessions: ManagedAgentSessionSummary[];
    nextCursor?: string;
  }>;
  getSession(
    sessionId: string,
    options: ManagedAgentRequestOptions,
  ): Promise<ManagedAgentSessionSummary>;
  renameSession?(
    sessionId: string,
    displayName: string,
    options: ManagedAgentCommandOptions,
  ): Promise<{ displayName: string }>;
  getTranscript(
    sessionId: string,
    options: ManagedAgentRequestOptions & {
      before?: string;
      limit?: number;
    },
  ): Promise<ManagedAgentSessionTranscript>;
  createSession(
    request: {
      text: string;
      input?: ManagedInputBlock[];
      memoryStoreId?: string;
    },
    options: ManagedAgentCommandOptions,
  ): Promise<ManagedAgentTurnAdmission>;
  submitPrompt(
    sessionId: string,
    request: { text: string; input?: ManagedInputBlock[] },
    options: ManagedAgentCommandOptions,
  ): Promise<ManagedAgentTurnAdmission & { operationId?: string }>;
  cancel(
    sessionId: string,
    turnId: string,
    options: ManagedAgentCommandOptions,
  ): Promise<{
    sessionId: string;
    turnId: string;
    operationId: string;
  }>;
  // 【補足】SSE でセッションイベントを購読する。戻り値は AsyncIterable で、呼び出し側は
  // `for await (const ev of provider.subscribeEvents(...))` で 1 件ずつ受け取る。
  // lastEventId を渡すとその続きから再開し、signal の abort で購読を終了する。
  subscribeEvents(
    sessionId: string,
    options: ManagedAgentRequestOptions & {
      lastEventId?: number;
      /**
       * Called once the stream connection has been (re-)established. An
       * established stream can stay silent indefinitely — heartbeats are
       * not events — so this is the only liveness signal that does not
       * depend on stream activity.
       *
       * 日本語
       * ストリーム接続が確立（または再確立）されたときに 1 回呼ばれる。確立済みのストリームは
       * いつまでも無音でありうる（ハートビートはイベントではない）ため、これがストリームの活動に
       * 依存しない唯一の生存シグナルとなる。
       */
      onEstablished?(): void;
      /**
       * Called for each complete heartbeat or comment frame the stream
       * delivers. Heartbeats never decode into events, so on an idle
       * Session this is the only sign of life an established stream gives.
       *
       * 日本語
       * ストリームが届けるハートビートまたはコメントフレームが 1 つ完結するたびに呼ばれる。
       * ハートビートはイベントにデコードされないため、アイドル状態のセッションでは
       * これが確立済みストリームの唯一の生存の証となる。
       */
      onAlive?(): void;
    },
  ): AsyncIterable<ManagedAgentSessionEvent>;
}

export interface ManagedAgentWorkspace {
  workspaceId: string;
  displayName: string;
  state: string;
  canCreateSession: boolean;
  defaultCwdRelative?: string;
  canSelectDirectory?: boolean;
}
