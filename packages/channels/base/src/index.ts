// 【補足】このファイルの役割: パッケージ `@qwen-code/channel-base` の公開エントリポイント（バレルファイル）。
// package.json の "main"/"exports" が dist/index.js を指しており、各チャネル実装
// （packages/channels/{dingtalk,wecom,email,github,telegram ...}）や packages/cli の channel コマンドは
// このファイル経由で基盤クラス・型・ヘルパーを import する。ここで再エクスポートされないものは
// パッケージ外からは使えない（Java のパッケージ公開 API を 1 か所に列挙するイメージ）。
// 【補足】`export type { ... }` は型だけの再エクスポートで、コンパイル後の JS には残らない
// （verbatimModuleSyntax 設定下では型と値を区別して書く必要がある）。
export {
  getGlobalQwenDir,
  getWorkspaceScopeDirName,
  resolvePath,
} from './paths.js';
export {
  appendChannelEvent,
  channelEventFilePath,
  channelEventScopeDir,
  CHANNEL_EVENT_MAX_READ,
  CHANNEL_EVENT_TYPES,
  readChannelEvents,
} from './channel-events.js';
export type { ChannelEventQuery, ChannelEventType } from './channel-events.js';
export {
  PollingChannelBase,
  MIN_POLL_INTERVAL_MS,
  MAX_POLL_INTERVAL_MS,
} from './PollingChannelBase.js';
// 【補足】エージェントとの橋渡し: AcpBridge（ACP プロトコルで子プロセスの qwen と通信）、
// DaemonChannelBridge（qwen serve デーモンのセッションと通信）、および共通インターフェース ChannelAgentBridge。
export { ACP_EVENT_LOOP_STALL_RESTART_MS, AcpBridge } from './AcpBridge.js';
export {
  ACP_PRIVATE_PARENT_CAPABILITY_ENV,
  ACP_PRIVATE_PARENT_CAPABILITY_META_KEY,
  CHANNEL_BTW_METHOD,
  CHANNEL_OUTPUT_MODE_META_KEY,
  CHANNEL_PROMPT_DISPLAY_TEXT_META_KEY,
  CHANNEL_TASK_OUTPUT_META_KEY,
  CHANNEL_TASK_RESULT_META_KEY,
  CHANNEL_TASK_RESULT_PARTIAL_META_KEY,
  CHANNEL_TURN_NOTICE_META_KEY,
  CHANNEL_WORKFLOW_ORIGIN_META_KEY,
  MID_TURN_DRAIN_BATCH,
  MID_TURN_QUEUE_MAX_CHARS,
  MID_TURN_QUEUE_MAX_MESSAGES,
  parseChannelWorkflowOrigin,
} from './ChannelAgentBridge.js';
export type {
  AvailableCommand,
  BackgroundResponseContext,
  BridgeSessionInfo,
  ChannelBtwResult,
  ChannelAgentBridge,
  ChannelLoopToolCreateInput,
  ChannelLoopToolHandler,
  ChannelLoopToolResult,
  ChannelToolContext,
  ChannelToolDefinition,
  ChannelWorkflowOrigin,
  PermissionRequestEvent,
  PermissionResolvedEvent,
  SessionDiedEvent,
  ToolCallEvent,
} from './ChannelAgentBridge.js';
export {
  CHANNEL_PROMPT_AUTHORIZATION_META_KEY,
  CHANNEL_PROMPT_META_KEY,
} from './ChannelAgentBridge.js';
export type { AcpBridgeOptions } from './AcpBridge.js';
export { DaemonChannelBridge } from './DaemonChannelBridge.js';
export type {
  DaemonChannelBridgeOptions,
  DaemonChannelLoopMcpHost,
  DaemonChannelEvent,
  DaemonChannelSessionClient,
  DaemonChannelSessionFactory,
  DaemonChannelSessionFactoryRequest,
  DaemonPromptCompleteEvent,
  DaemonPermissionRequestEvent,
  DaemonPermissionResolvedEvent,
} from './DaemonChannelBridge.js';
// 【補足】ChannelBase は全チャネル実装が継承する中核の抽象クラス（受信処理、ゲート判定、セッション割り当て、返信送信）。
export { ChannelBase, CLEAR_CANCEL_TIMEOUT_MS } from './ChannelBase.js';
export {
  CHANNEL_PROACTIVE_DELIVERY_ERROR_CODE,
  ChannelProactiveDeliveryError,
  isChannelProactiveDeliveryError,
} from './ChannelProactiveDeliveryError.js';
export type { ChannelProactiveDeliveryDisposition } from './ChannelProactiveDeliveryError.js';
// 【補足】PR に紐付いた既存セッションへのプロンプト注入（bound session）関連のエラーとプロンプト生成。
export {
  BoundSessionGoneError,
  BoundSessionQueueFullError,
  BoundSessionUnavailableError,
} from './bound-session-delivery.js';
export {
  BOUND_ACTION_TEMPLATE_MAX_CODE_POINTS,
  BOUND_ACTION_VARIABLE_MAX_CODE_POINTS,
  BOUND_EVENT_PLATFORMS,
  BOUND_PROMPT_BODY_MAX_CODE_POINTS,
  DEFAULT_BOUND_ROLE_GUIDANCE,
  DEFAULT_BOUND_ROLE_GUIDANCE_BY_LANGUAGE,
  boundActionTemplateEntries,
  buildBoundEventPrompt,
  isBoundActionKey,
  renderBoundActionTemplate,
  resolveBoundActionTemplate,
  validateBoundActionEntries,
} from './bound-session-prompt.js';
export type {
  BoundActionKeyVocabulary,
  BoundActionTemplateSource,
  BoundActionValues,
  BoundEventPlatform,
  BoundEventPromptParts,
  BoundPromptLanguage,
} from './bound-session-prompt.js';
export type {
  ChannelBaseOptions,
  ChannelMemoryRecallCacheStatus,
  ChannelMemoryRecallObservation,
  ChannelMemoryRecallResult,
  ChannelLoopController,
} from './ChannelBase.js';
export { ChannelLoopScheduler } from './ChannelLoopScheduler.js';
export { CHANNEL_LOOP_MCP_SERVER_NAME } from './ChannelLoopTools.js';
export type {
  ChannelLoopSchedulerOptions,
  ChannelLoopRunner,
} from './ChannelLoopScheduler.js';
export {
  buildChannelWebhookPrompt,
  resolveChannelWebhookTarget,
} from './ChannelWebhookTask.js';
export type {
  ChannelWebhookConfig,
  ChannelWebhookRunOptions,
  ChannelWebhookSourceConfig,
  ChannelWebhookTargetConfig,
  ChannelWebhookTask,
} from './ChannelWebhookTask.js';
export { ChannelLoopStore } from './ChannelLoopStore.js';
export type {
  ChannelLoop,
  ChannelLoopInput,
  ChannelLoopPatch,
  ChannelLoopStatus,
  ChannelLoopStoreOptions,
} from './ChannelLoopStore.js';
// 【補足】アクセス制御（ゲート）: 個人チャット/グループ/送信者ごとの受付可否とペアリング（承認コード）管理。
export { resolvePrivatePolicy } from './private-policy.js';
export { PairingStore } from './PairingStore.js';
export type {
  CreatePairingRequestResult,
  PairingRequest,
  PairingSubject,
} from './PairingStore.js';
export { GroupGate, lowercaseGroupAllowedUsers } from './GroupGate.js';
export type { GroupCheckResult } from './GroupGate.js';
export { DmGate } from './DmGate.js';
export type { DmCheckResult } from './DmGate.js';
export { SenderGate } from './SenderGate.js';
export type { SenderCheckResult } from './SenderGate.js';
// 【補足】受信メッセージ → エージェントセッションの対応付け（ルーティング）と、入力のサニタイズ。
export { SessionRouter } from './SessionRouter.js';
export {
  singleScopeRoutingKey,
  unwrapMessageRoutingKey,
  wrapMessageRoutingKey,
} from './SessionRouter.js';
export {
  sanitizeSenderName,
  sanitizePromptText,
  sanitizeDisplayText,
  sanitizeLogText,
  truncateCodePoints,
  truncateUtf16Units,
} from './sanitize.js';
export { isTerminalTaskLifecycleType, PR_BINDING_ROLES } from './types.js';
export {
  CHANNEL_OUTPUT_MODE_FIELD,
  DEFAULT_CHANNEL_OUTPUT_MODE,
  parseChannelOutputMode,
} from './output-mode.js';
export { ChannelOutputTurn } from './output-turn.js';
export type { ChannelOutputDecision } from './output-turn.js';
export { BackgroundOutputCoordinator } from './background-output-coordinator.js';
export type {
  BackgroundOutputDelivery,
  BackgroundOutputPacket,
  BackgroundOutputTarget,
  BackgroundOutputCoordinatorOptions,
} from './background-output-coordinator.js';
export type {
  Attachment,
  ChannelBoundSessions,
  ChannelConfig,
  ChannelConfigEnumFieldDescriptor,
  ChannelConfigFieldDescriptor,
  ChannelConfigFieldKind,
  ChannelConfigFieldOption,
  ChannelConfigNestedFieldDescriptor,
  ChannelConfigNumberFieldDescriptor,
  ChannelConfigObjectFieldDescriptor,
  ChannelConfigPlainValueFieldDescriptor,
  ChannelConfigValueFieldDescriptor,
  ChannelIdentityConfig,
  ChannelManagementDescriptor,
  ChannelMemoryIntentClassifier,
  ChannelMemoryIntentClassifierResult,
  ChannelMemoryScopeConfig,
  ChannelMemoryScopeMode,
  ChannelOutputMode,
  ChannelOutputSegmentContext,
  ChannelOutputSegmentEndReason,
  ChannelPermissionDecision,
  ChannelPermissionRequestContext,
  ChannelPlugin,
  ChannelPromptOwner,
  ChannelProactiveTarget,
  ChannelQrLoginDescriptor,
  ChannelQrLoginHandlers,
  ChannelRuntimeIdentity,
  ChannelRuntimeMemoryScope,
  ChannelTaskCancellationReason,
  ChannelTaskLifecycleBase,
  ChannelTaskLifecycleEvent,
  ChannelType,
  ChannelUserInputRequestContext,
  ChannelUserInputResponse,
  ChannelUserQuestion,
  DispatchMode,
  DmPolicy,
  Envelope,
  GroupConfig,
  GroupPolicy,
  PrBindingEntry,
  PrBindingRole,
  PrBindingsSnapshot,
  PrBindingSummary,
  PrivatePolicy,
  GroupSenderPolicy,
  ObservedChannelIdentity,
  ObservedChannelContactObservation,
  ObservedChannelContact,
  ObservedChannelRelatedContact,
  ObservedChannelTopic,
  ObservedChannelGroup,
  ObservedChannelContactGraph,
  SanitizedToolCallEvent,
  SenderPolicy,
  SessionScope,
  SessionTarget,
  UserInputPresentationResult,
  UserInputSettlementReason,
} from './types.js';
export { matchMessageRoute } from './message-routes.js';
export type { MatchedMessageRoute } from './message-routes.js';
// 【補足】マネージド経路（Java コントロールプレーン経由）のアダプター共通契約。
export type {
  ManagedChannelAdapter,
  ManagedChannelCapabilities,
  ManagedChannelPolicy,
  ManagedInboundEvent,
  ManagedClaimedDelivery,
  ManagedReceipt,
  ManagedChannelControlPlane,
} from './managed-channel.js';
export {
  MANAGED_OUTBOUND_LIMIT,
  validManagedReceipt,
  CHANNEL_INBOUND_TRUNCATION_NOTICE,
  fitInboundText,
} from './managed-channel.js';
