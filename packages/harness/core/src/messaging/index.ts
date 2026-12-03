/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Cross-session peer messaging.
 *
 * See docs/designs/2026-08-08-cross-session-peer-messaging.md for the design,
 * and §6.8 in particular for the security posture: there is no verified sender
 * identity, only same-uid filesystem isolation.
 *
 * 日本語
 * セッション間のピアメッセージング（cross-session peer messaging）。
 *
 * 設計は docs/designs/2026-08-08-cross-session-peer-messaging.md を参照。特にセキュリティ方針は §6.8。
 * 送信者の身元を検証する仕組みは無く、あるのは同一ユーザー（uid）によるファイルシステムの隔離だけである。
 *
 * 【補足】このファイルの役割: messaging モジュールの公開窓口（バレル: barrel export）。
 * 同じマシン上で動く複数の Qwen Code セッション同士が、Unix ドメインソケット（UDS）経由で
 * メッセージを送り合う機能の各部品を再エクスポートする。全体の流れ:
 *   送信: SendMessage ツール → uds-client.ts（エンベロープに包んで送る）
 *   受信: uds-server.ts → inbound-policy.ts（受け入れ/保留/拒否の判定）→ モデルへ注入
 *   探索: session-registry.ts（稼働中セッションの登録簿）・peer-listing.ts・list-agents-tool.ts
 */

// 【補足】機能フラグ（機能全体・ListAgents・権限モード申告の有効/無効）
export {
  CROSS_SESSION_FEATURE_NAME,
  CROSS_SESSION_LIST_AGENTS_FEATURE_NAME,
  CROSS_SESSION_MODE_EMIT_FEATURE_NAME,
  isCrossSessionMessagingEnabled,
  isListAgentsToolEnabled,
  isPeerModeEmitEnabled,
} from './cross-session-feature.js';

// 【補足】<cross-session-message> エンベロープの生成・解析
export {
  CROSS_SESSION_MESSAGE_TAG,
  buildCrossSessionEnvelope,
  extractEnvelopeMeta,
  guardEnvelopeBody,
  parseCrossSessionEnvelope,
  type CrossSessionEnvelope,
  type PeerModeClass,
} from './cross-session-envelope.js';

// 【補足】ピアアドレス（`uds:...`）の扱いと転送ループ検出
export {
  HOP_ID_LENGTH,
  MAX_HOP_CHAIN,
  MAX_PEER_ADDRESS_LENGTH,
  UDS_ADDRESS_PREFIX,
  hopChainContains,
  hopIdForAddress,
  isLocalIpcPath,
  isValidPeerAddress,
  parsePeerAddress,
  toUdsAddress,
} from './peer-address.js';

// 【補足】稼働中セッションの登録簿（レジストリファイル）の読み書きと生存確認
export {
  PEER_PROTOCOL_VERSION,
  getProcessStartMs,
  getSessionRegistryDir,
  getSessionRegistryPath,
  isProcessAlive,
  listLivePeerSessions,
  isKnownPeerAddress,
  probeSocket,
  readSessionRegistry,
  refreshSessionRegistryEntry,
  removeSessionRegistryEntry,
  writeSessionRegistryEntry,
  type LivePeerSession,
  type SessionKind,
  type SessionRegistryEntry,
  type SessionStatus,
} from './session-registry.js';

// 【補足】受信メッセージの受け入れポリシー（即時配送・ユーザー承認待ちの保留・拒否）
export {
  HOLD_SETTLEMENT_BUDGET_MS,
  INBOUND_SEVERITY,
  MAX_HELD_MESSAGES,
  applyInboundPolicy,
  currentModeClass,
  decideInboundPolicy,
  describeEffectiveInboundPolicy,
  listHeldMessages,
  modeClassOf,
  reevaluateHeldMessages,
  resolveHeldMessage,
  setCrossSessionInboundResolver,
  setHeldMessageListener,
  setPeerReceiptSink,
  setPermissionModeGetter,
  setReviewSurfaceAvailable,
  settleHeldMessagesOnShutdown,
  withdrawHeldMessageClaim,
  type CrossSessionInbound,
  type CrossSessionInboundSource,
  type HeldApprovalRequest,
  type HeldPeerMessage,
  type HoldCause,
  type InboundPolicyDecision,
  type PeerMessageStatus,
  type ResolvedCrossSessionInbound,
} from './inbound-policy.js';

// 【補足】UI 表示用のメッセージプレビュー整形（長さ制限・無害化・送信者表記）
export {
  EMPTY_BODY_PLACEHOLDER,
  MAX_BODY_LINES,
  MAX_BODY_LINE_LENGTH,
  MAX_CLAIMED_NAME_LENGTH,
  MAX_FEED_BODY_LINES,
  MAX_FEED_BODY_LINE_LENGTH,
  MAX_PREVIEW_LENGTH,
  UNKNOWN_PEER_LABEL,
  boundPeerBodyForFeed,
  formatPeerAttribution,
  joinPeerAttribution,
  labelCarriesHandle,
  sanitizeForDisplay,
  summarizeHeldMessage,
  type BoundedPeerBody,
  type HeldMessageSummary,
  type PeerAttribution,
} from './peer-message-preview.js';

// 【補足】メッセージに添付されたファイルの受け渡し
export {
  MAX_PEER_FILES,
  MAX_PEER_FILE_BYTES,
  describePeerFiles,
  discardPeerFiles,
  injectPeerFilePrefix,
  materializePeerFiles,
  type PeerFileRef,
} from './peer-files.js';

// 【補足】送信側（クライアント）と受信側（サーバー）
export { ownSelfToken, sendCrossSessionMessage } from './uds-client.js';

export {
  boundMessagingSocket,
  ensureSelfToken,
  getDefaultUdsSocketPath,
  startUdsMessaging,
  type UdsMessagingHandle,
} from './uds-server.js';

// 【補足】ユーザー入力中の @メンションからピアを解決する
export {
  MAX_ASK_CANDIDATES,
  MAX_MENTIONABLE_LABEL_LENGTH,
  escapePeerLabel,
  isMentionableLabel,
  mentionableLabelFor,
  parsePeerMentions,
  resolvePeerMentions,
  type PeerMentionResolution,
} from './peer-mention.js';

// 【補足】ピア一覧の作成・表示名やハンドルの付与・宛先の解決
export {
  addressLabel,
  assignPeerLabels,
  baseNameForSession,
  boundPeerIdentity,
  displayNameForSession,
  formatPeersForModel,
  handleFact,
  humanizeAge,
  listAllPeers,
  peerHandle,
  peerHandleFromAddress,
  resolvePeerRecipient,
  shortRef,
  type NameableSession,
  type OwnPeerIdentity,
  type PeerEntry,
  type PeerRecipientResolution,
  type StalePeerAddress,
} from './peer-listing.js';

// 【補足】モデル向けツールと、破棄ログのレート制限
export { ListAgentsTool } from './list-agents-tool.js';

export { createPeerDropReporter, peerDropReporter } from './peer-guard.js';
