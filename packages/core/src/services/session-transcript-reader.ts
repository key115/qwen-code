/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: セッションのトランスクリプト（`<sessionId>.jsonl`、ChatRecord を
// 1 行 1 レコードで追記したログ）を読み取り専用で解析する「リーダー」の中核。
// 主な機能:
//   1. JSONL を走査して uuid → バイト位置（セグメント）の索引 TranscriptIndex を作り、
//      プロセス内 LRU キャッシュ（indexCache）に保持する（追記分だけ再走査する増分構築あり）。
//   2. その索引を使い、ページ単位（前方/後方）の読み出し、ターン一覧（ナビゲーション）、
//      セッション再開（resume）用のランタイム状態の復元（SessionRestoreProjection）を行う。
//   3. ページング用カーソル/スナップショットを HMAC 署名付き base64url 文字列として発行・検証する。
//   4. 「最後のユーザー入力時刻」をサイドカーファイル（session-prompt-time-sidecar.ts）と併用して求める。
// 書き込み側は chatRecordingService.ts（ChatRecord の定義もそこ）。daemon の HTTP ルートや
// Managed セッション（managed-runtime/）からも呼ばれる。巨大ファイル対策としてサイズ上限・
// 協調的 yield（CooperativeReadScheduler）・同時構築数制限（TranscriptBuildSemaphore）を備える。

import {
  mergeHookExecution,
  parseHookLifecycle,
  summarizeHookExecutions,
  type HookExecutionEntry,
  type HookTurnPage,
} from '../telemetry/hook-lifecycle-contract.js';

import {
  restoreSessionSources,
  type SessionSourcesRestoreState,
} from './session-sources.js';

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import { getHeapStatistics } from 'node:v8';
import type { Content, Part } from '@google/genai';
import { Storage } from '../config/storage.js';
import { userPromptTimestamp } from './last-user-prompt-time.js';
import * as jsonl from '../utils/jsonl-utils.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { addDaemonRequestAttribute } from '../telemetry/daemon-tracing.js';
import {
  localManagedSessionKey,
  readSessionTitleInfoFromFileSync,
} from '../utils/sessionStorageUtils.js';
import {
  ManagedSessionProjectionLimitError,
  readManagedSessionRecordsAndTitle,
} from '../managed-runtime/managed-session-message-projection.js';
import {
  MANAGED_SESSION_HEADER_SUBTYPE,
  ManagedSessionRecordError,
} from '../managed-runtime/managed-session-records.js';
import type { HistoryGap } from '../utils/conversation-chain.js';
import { parseGoalStateRecordPayloadV2 } from '../goals/goal-reducer.js';
import type { GoalStateRecordPayloadV2 } from '../goals/goal-protocol.js';
import {
  isValidSessionApprovalModePayload,
  isValidSessionWorkflowModePayload,
  isValidSessionModelPayload,
  isTurnResultRecordPayload,
  normalizeSessionApprovalModePayload,
  type AttributionSnapshotPayload,
  type ChatRecord,
  type ParentSessionRecordPayload,
  type SessionModelRecordPayload,
  type SessionApprovalModeRecordPayload,
  type SessionWorkflowModeRecordPayload,
  type SessionSourceRecordPayload,
  type TitleSource,
  type UiTelemetryRecordPayload,
} from './chatRecordingService.js';
import {
  isApiHistoryCompressionCandidate,
  SessionApiHistoryAccumulator,
} from './session-api-history.js';
import {
  isResumeTokenCountsCandidate,
  ResumeTokenCountsAccumulator,
  type ResumeTokenCounts,
} from './session-resume-token-counts.js';
import {
  getSessionTurnRecordHint,
  type SessionTurnRecordHint,
  SessionTurnStateAccumulator,
} from './session-turn-state.js';
import {
  isGoalRecoveryCandidate,
  normalizeGoalRecoveryRecord,
  selectGoalRecoveryFromRecords,
  type GoalRecoveryRecord,
  type GoalRecoverySelection,
} from '../goals/goal-persistence.js';
import type { UiEvent } from '../telemetry/uiTelemetry.js';
import type { AttributionSnapshot } from './commitAttribution.js';
import type { FileHistorySnapshot } from './fileHistoryService.js';
import { SessionFileHistoryAccumulator } from './session-file-history-state.js';
import {
  SessionExecutionEngineAccumulator,
  type SessionExecutionEngine,
  type SessionExecutionEngineAccumulatorSnapshot,
  type SessionExecutionEngineState,
} from './session-execution-engine.js';
import {
  addPromptUuidToBloom,
  buildPromptUuidBloom,
  decodePromptUuidBloom,
  encodePromptUuidBloom,
  promptUuidBloomMayContain,
  readSessionPromptTimeSidecarAsync,
  sessionPromptTimeSidecarPath,
  writeSessionPromptTimeSidecar,
  type SessionPromptTimeSidecar,
  type SessionPromptTimeUuidBloom,
} from './session-prompt-time-sidecar.js';
import {
  selectActiveSideArtifactRecordUuids,
  SessionArtifactSnapshotAccumulator,
  type RebuiltSessionArtifactSnapshot,
} from './session-artifact-persistence.js';
import {
  aggregateTranscriptRecordFragments,
  isLifecycleUiTelemetryEvent,
  isUserPromptSubmitContextPartText,
  isTranscriptConversationRecord,
  projectUserTranscriptForDisplay,
  stripGeneratedAttachmentTokens,
  type TranscriptRecordInput,
  type TranscriptRecordType,
  validateTranscriptRecord,
  walkTranscriptUuidChain,
} from '../utils/transcript-records.js';
import {
  parseBranchCheckpointPayload,
  resolveBranchPoints,
  type BranchPointRecord,
} from './branch-points.js';

// `limit` counts active ChatRecords (replay uuids), not replay events: one
// record can produce several events, and a backward page may expand past
// `limit` to keep turn and tool-call/result boundaries intact.
// `limit` は再生（replay）イベント数ではなく、有効な ChatRecord（replay uuid）の数を数える。
// 1 レコードが複数イベントを生むことがあり、後方ページはターンやツール呼び出し/結果の
// 境界を壊さないよう `limit` を超えて広がることがある。
// 【補足】以下はページサイズ・バイト上限などの定数群。*_BYTES はすべてバイト単位。
export const SESSION_TRANSCRIPT_DEFAULT_LIMIT = 100;
export const SESSION_TRANSCRIPT_MAX_LIMIT = 500;
export const SESSION_TRANSCRIPT_CURSOR_VERSION = 1 as const;
export const SESSION_TRANSCRIPT_TURN_INDEX_VERSION = 1 as const;
export const SESSION_TRANSCRIPT_MAX_INDEX_BYTES = 1024 * 1024 * 1024;
export const SESSION_TRANSCRIPT_MAX_LINE_BYTES = 32 * 1024 * 1024;
export const SESSION_TRANSCRIPT_MAX_ALL_REPLAY_BYTES = 256 * 1024 * 1024;
const SESSION_TRANSCRIPT_MAX_PROMPT_TIME_BYTES = 256 * 1024 * 1024;
export const SESSION_TRANSCRIPT_MAX_PAGE_BYTES = 4 * 1024 * 1024;
// Hard source-byte ceiling for one backward page, counting everything the
// turn-alignment and pair extensions add above the soft `maxBytes`
// selection budget. It is a backstop, not the only bound: each expansion is
// also capped at a bounded multiple of the caller's `maxBytes`. The
// workspace route caps serialized responses at twice this value, leaving
// headroom for the envelope; a single aggregated record can still exceed
// both caps (the always-take-one-record rule admits it so pagination
// cannot dead-end), in which case that anchor reports
// transcript_page_too_large.
//
// 日本語
// 後方ページ 1 回分のソースバイト数のハード上限。ターン境界合わせやペア（ツール呼び出し/結果）
// 拡張によって、緩い選択予算 `maxBytes` を超えて追加される分もすべて含めて数える。
// これは最後の安全弁であり唯一の制限ではない: 各拡張は呼び出し元の `maxBytes` の一定倍にも
// 制限される。workspace ルートはシリアライズ後のレスポンスをこの値の 2 倍で打ち切り、
// エンベロープ分の余裕を残す。ただし集約済みの単一レコードは両方の上限を超え得る
// （ページングが行き詰まらないよう「必ず 1 レコードは取る」規則がそれを許容する）。
// その場合そのアンカーは transcript_page_too_large を報告する。
export const SESSION_TRANSCRIPT_MAX_EXPANDED_PAGE_BYTES = 16 * 1024 * 1024;

export class InvalidSessionTranscriptCursorError extends Error {
  constructor(message = 'Invalid transcript cursor') {
    super(message);
    this.name = 'InvalidSessionTranscriptCursorError';
  }
}

export class InvalidSessionTranscriptTurnAnchorError extends Error {
  constructor(message = 'Invalid transcript turn anchor') {
    super(message);
    this.name = 'InvalidSessionTranscriptTurnAnchorError';
  }
}

export class SessionTranscriptSnapshotUnavailableError extends Error {
  constructor(sessionId: string) {
    super(`Transcript snapshot is unavailable for session ${sessionId}`);
    this.name = 'SessionTranscriptSnapshotUnavailableError';
  }
}

class EmptySessionTranscriptError extends SessionTranscriptSnapshotUnavailableError {}

export type SessionTranscriptLimitDimension =
  | 'snapshot'
  | 'line'
  | 'index'
  | 'replay'
  | 'artifact_library';

export class SessionTranscriptTooLargeError extends Error {
  readonly dimension: SessionTranscriptLimitDimension;
  readonly measuredBytes?: number;
  readonly retryable?: boolean;

  constructor(
    readonly sessionId: string,
    readonly snapshotSize: number,
    readonly maxBytes: number,
    details?: {
      dimension?: SessionTranscriptLimitDimension;
      measuredBytes?: number;
      retryable?: boolean;
    },
  ) {
    const dimension = details?.dimension ?? 'snapshot';
    const measuredBytes = details?.measuredBytes;
    const message =
      dimension === 'snapshot'
        ? `Transcript snapshot for session ${sessionId} is too large to index (${snapshotSize} bytes, max ${maxBytes} bytes)`
        : `Transcript ${dimension} for session ${sessionId} exceeds limit (${measuredBytes ?? snapshotSize} bytes, max ${maxBytes} bytes; file size ${snapshotSize} bytes)`;
    super(message);
    this.name = 'SessionTranscriptTooLargeError';
    this.dimension = dimension;
    if (measuredBytes !== undefined) {
      this.measuredBytes = measuredBytes;
    }
    if (details?.retryable !== undefined) {
      this.retryable = details.retryable;
    }
  }
}

export class SessionTranscriptPageTooLargeError extends Error {
  constructor(
    readonly sessionId: string,
    readonly pageBytes: number,
    readonly maxBytes: number,
  ) {
    super(
      `Transcript page for session ${sessionId} exceeds the page budget (${pageBytes} bytes, max ${maxBytes} bytes)`,
    );
    this.name = 'SessionTranscriptPageTooLargeError';
  }
}

export interface SessionTranscriptCursorState {
  v: typeof SESSION_TRANSCRIPT_CURSOR_VERSION;
  sessionId: string;
  fileIdentity: SessionTranscriptFileIdentity;
  snapshotSize: number;
  position: number;
  /** Omitted for legacy oldest-to-newest cursors. （従来の古い→新しい順カーソルでは省略される） */
  direction?: 'backward';
  leafUuid: string;
  startTime: string;
  lastUpdated: string;
  replay?: unknown;
}
// 【補足】SessionTranscriptCursorState はページングカーソルの中身。fileIdentity（dev/ino）と
// snapshotSize でファイルの同一性と読み取り時点を固定し、position は次に読む位置。
// encodeCursorState() で HMAC 署名付き base64url 文字列にしてクライアントへ渡す。

export interface SessionTranscriptSnapshotState {
  v: typeof SESSION_TRANSCRIPT_TURN_INDEX_VERSION;
  kind: 'turn_index';
  sessionId: string;
  fileIdentity: SessionTranscriptFileIdentity;
  snapshotSize: number;
  leafUuid: string;
  startTime: string;
  lastUpdated: string;
}

export type SessionTranscriptNavigationTurnKind =
  | 'prompt'
  | 'realtime'
  | 'scheduled';

export interface SessionTranscriptNavigationTurn {
  ordinal: number;
  turnId: string;
  kind: SessionTranscriptNavigationTurnKind;
  promptId?: string;
  historyPromptId?: string;
  timestamp?: string;
  label: string;
  detail?: string;
}

export interface SessionTranscriptReadTurnIndexOptions {
  snapshot?: string;
  start?: number;
  limit?: number;
  signal?: AbortSignal;
}

export interface SessionTranscriptTurnIndexPage {
  v: typeof SESSION_TRANSCRIPT_TURN_INDEX_VERSION;
  sessionId: string;
  snapshot: string;
  totalTurns: number;
  start: number;
  turns: SessionTranscriptNavigationTurn[];
  startTime?: string;
  lastUpdated?: string;
}

export interface SessionTranscriptReadPageOptions {
  cursor?: string;
  /** Start a forward page containing this navigation turn record. （このナビゲーションターンのレコードを含む前方ページから開始する） */
  atRecordId?: string;
  /** Freeze an explicit anchor to a turn-index snapshot. （明示アンカーをターン索引スナップショットに固定する） */
  snapshot?: string;
  /** Start a newest-to-oldest snapshot immediately before this active record. （この有効レコードの直前から新しい→古い順のスナップショットを開始する） */
  beforeRecordId?: string;
  /** Start at the persisted tail and page newest-to-oldest. （永続化済みの末尾から新しい→古い順にページングする） */
  direction?: 'backward';
  limit?: number;
  maxBytes?: number;
  signal?: AbortSignal;
}

export interface SessionTranscriptRecordPage {
  sessionId: string;
  filePath: string;
  records: ChatRecord[];
  gaps: HistoryGap[];
  hasMore: boolean;
  direction?: 'backward';
  nextCursorState?: SessionTranscriptCursorState;
  replay?: unknown;
  startTime: string;
  lastUpdated: string;
  branchPointsByAssistantUuid?: Readonly<Record<string, string>>;
  targetRecordId?: string;
  hasOlder?: boolean;
}

export type SessionRestoreReplaySelection =
  | { kind: 'none' }
  | { kind: 'all'; hideInheritedHistory: boolean }
  | {
      kind: 'recent';
      limit: number;
      hideInheritedHistory: boolean;
    };

export interface SelectiveSessionRestoreOptions {
  replay: SessionRestoreReplaySelection;
}

export interface SessionRestoreReplayPage {
  records: ChatRecord[];
  gaps: HistoryGap[];
  hasMore: boolean;
  anchorRecordId?: string;
  replay?: unknown;
  branchPointsByAssistantUuid?: Readonly<Record<string, string>>;
  goalRecoverySourceUuid?: string;
  goalBootstrapRecords?: GoalRecoveryRecord[];
}

export interface SessionRuntimeResumeState extends SessionSourcesRestoreState {
  apiHistory: Content[];
  completedToolCallIds?: string[];
  resumeTokenCounts?: ResumeTokenCounts;
  uiTelemetryEvents: UiEvent[];
  /** Original conversation clock, retained after the outer projection is consumed. （元の会話開始時刻。外側の projection を消費した後も保持される） */
  conversationStartTime?: string;
  attributionSnapshot?: AttributionSnapshot;
  historyGaps?: HistoryGap[];
  recording: {
    lastCompletedUuid: string;
    turnParentUuids: Array<string | null>;
    turnPromptIds?: Array<string | undefined>;
    turnDaemonPromptIds?: Array<string | undefined>;
    customTitle?: string;
    titleSource?: TitleSource;
    parentSessionId?: string;
    sourceType?: string;
    sourceId?: string;
    sessionModel?: SessionModelRecordPayload;
    sessionApprovalMode?: SessionApprovalModeRecordPayload;
    sessionWorkflowMode?: SessionWorkflowModeRecordPayload;
    lastAssistantModel?: string;
    executionEngine?: SessionExecutionEngine;
  };
  fileHistorySnapshots?: FileHistorySnapshot[];
  artifactSnapshot?: RebuiltSessionArtifactSnapshot;
  /** Damage warnings from the artifact rebuild, present even when no
   * readable record produced a snapshot (an all-refused journal). The
   * first-open seed gates on these like the load funnel does.
   * （アーティファクト再構築時の破損警告。読めるレコードがスナップショットを生まなかった場合
   * （すべて拒否されたジャーナル）でも存在する。初回オープンの seed は load funnel と同様に
   * これで判定する） */
  artifactJournalWarnings?: readonly string[];
  /** Whether the transcript read completed (no torn tail). The first-open
   * projection seed gates on this exactly like the load seed's
   * sourceReadComplete; sourcesUnavailable is broader (it also flags a
   * damaged sources snapshot, which does not narrow artifact delivery).
   * （トランスクリプトの読み取りが完了したか（末尾が書きかけで途切れていないか）。初回オープンの
   * projection seed は load seed の sourceReadComplete と全く同様にこれで判定する。
   * sourcesUnavailable はより広い条件（破損した sources スナップショットも示すが、
   * それはアーティファクト配信を狭めない）） */
  sourceReadComplete?: boolean;
  goalRecords: GoalRecoveryRecord[];
  goalRecoverySourceUuid?: string;
  initialTurn: number;
  backgroundNotificationTaskIds: string[];
}

export interface SessionRestoreProjection {
  sessionId: string;
  filePath: string;
  startTime: string;
  lastUpdated: string;
  runtime: SessionRuntimeResumeState;
  executionEngine?: SessionExecutionEngineState;
  replay?: SessionRestoreReplayPage;
}

interface ManagedSessionRestoreProjectionInput {
  readonly sessionId: string;
  readonly records: readonly ChatRecord[];
  readonly replay: SessionRestoreReplaySelection;
  readonly filePath: string;
  readonly startTime: string;
  readonly lastUpdated: string;
  readonly executionEngine: SessionExecutionEngineState;
  readonly fallbackLastCompletedUuid: string;
  readonly customTitle?: string;
  readonly titleSource?: TitleSource;
}

/** Rebuilds the existing runtime resume shape from a durable Managed journal. （永続化された Managed ジャーナルから既存のランタイム再開用の形を再構築する） */
// 【補足】JSONL 索引を使わず、メモリ上のレコード配列を 1 回走査して各種 Accumulator
// （API 履歴・トークン数・ターン状態・ファイル履歴）に流し込み、最後に finish() で値を確定させる。
function buildManagedSessionRestoreProjection(
  input: ManagedSessionRestoreProjectionInput,
): SessionRestoreProjection {
  validateRestoreReplaySelection(input.replay);
  const records = [...input.records];
  const apiHistory = new SessionApiHistoryAccumulator();
  const resumeTokenCounts = new ResumeTokenCountsAccumulator();
  const turnState = new SessionTurnStateAccumulator(input.sessionId);
  const fileHistory = new SessionFileHistoryAccumulator();
  const uiTelemetryEvents: UiEvent[] = [];
  const goalRecords: GoalRecoveryRecord[] = [];
  let attributionSnapshot: AttributionSnapshot | undefined;
  let lastAssistantModel: string | undefined;
  let lastTokenCountsRecord: ChatRecord | undefined;
  let sessionSource: SessionSourceRecordPayload | undefined;
  for (const record of records) {
    if (record.sessionId !== input.sessionId) {
      throw new ManagedSessionRecordError(
        'Managed Session projection contains a record from another session.',
      );
    }
    turnState.addHint(getSessionTurnRecordHint(record, input.sessionId));
    apiHistory.add(record);
    try {
      fileHistory.add(record);
    } catch (error) {
      // The sink admits any file_history_snapshot carrying a systemPayload
      // and publishes it unvalidated, so a malformed batch does reach here;
      // skip it as the Legacy dispatch path does rather than failing the
      // whole restore.
      // シンク（書き込み側）は systemPayload を持つ file_history_snapshot を検証せずに
      // 受け入れ公開するため、不正なバッチは実際にここへ届く。復元全体を失敗させるのではなく、
      // Legacy のディスパッチ経路と同様にスキップする。
      debugLogger.warn(
        `restore projection: skipping malformed file_history_snapshot: ${error}`,
      );
    }
    if (isResumeTokenCountsCandidate(record)) lastTokenCountsRecord = record;
    if (isGoalRecoveryCandidate(record)) {
      const normalized = normalizeGoalRecoveryRecord(record);
      if (normalized) goalRecords.push(normalized);
    }
    if (record.subtype === 'ui_telemetry') {
      const uiEvent = (
        record.systemPayload as UiTelemetryRecordPayload | undefined
      )?.uiEvent;
      if (uiEvent && !isLifecycleUiTelemetryEvent(uiEvent)) {
        uiTelemetryEvents.push(uiEvent as UiEvent);
      }
    }
    if (record.subtype === 'attribution_snapshot') {
      const snapshot = (
        record.systemPayload as AttributionSnapshotPayload | undefined
      )?.snapshot;
      if (snapshot && typeof snapshot === 'object') {
        attributionSnapshot = snapshot;
      }
    }
    // The last one, as a Legacy restore reads it.
    // Legacy の復元と同様に、最後のものを採用する。
    if (record.type === 'system' && record.subtype === 'session_source') {
      sessionSource = record.systemPayload as
        | SessionSourceRecordPayload
        | undefined;
    }
    if (
      record.type === 'assistant' &&
      typeof record.model === 'string' &&
      record.model.trim()
    ) {
      lastAssistantModel = record.model;
    }
  }
  if (lastTokenCountsRecord) resumeTokenCounts.add(lastTokenCountsRecord);
  const turnStateValue = turnState.finish();
  const goalRecovery = selectGoalRecoveryFromRecords(goalRecords);
  const restoredTokenCounts = resumeTokenCounts.finish();
  const restoredFileHistory = fileHistory.finish();
  const runtime: SessionRuntimeResumeState = {
    apiHistory: apiHistory.finish(),
    // The managed projection rebuilds from the committed journal in full,
    // so the first-open seed's read-completeness gate holds by construction
    // (keeps the seed's managed behavior identical to the load funnel's).
    // managed projection はコミット済みジャーナル全体から再構築するので、初回オープン seed の
    // 読み取り完了ゲートは構造上必ず満たされる（seed の managed での挙動を load funnel と同一に保つ）。
    sourceReadComplete: true,
    ...(restoredTokenCounts ? { resumeTokenCounts: restoredTokenCounts } : {}),
    uiTelemetryEvents,
    ...(attributionSnapshot ? { attributionSnapshot } : {}),
    recording: {
      lastCompletedUuid:
        records[records.length - 1]?.uuid ?? input.fallbackLastCompletedUuid,
      turnParentUuids: turnStateValue.turnParentUuids,
      turnPromptIds: turnStateValue.turnPromptIds,
      turnDaemonPromptIds: turnStateValue.turnDaemonPromptIds,
      ...(input.customTitle !== undefined
        ? { customTitle: input.customTitle }
        : {}),
      ...(input.titleSource !== undefined
        ? { titleSource: input.titleSource }
        : {}),
      ...(sessionSource?.sourceType !== undefined
        ? { sourceType: sessionSource.sourceType }
        : {}),
      ...(sessionSource?.sourceId !== undefined
        ? { sourceId: sessionSource.sourceId }
        : {}),
      ...(lastAssistantModel !== undefined ? { lastAssistantModel } : {}),
      ...(input.executionEngine.status === 'verified' &&
      input.executionEngine.recorded
        ? { executionEngine: input.executionEngine.engine }
        : {}),
    },
    goalRecords,
    ...(goalRecovery.sourceUuid
      ? { goalRecoverySourceUuid: goalRecovery.sourceUuid }
      : {}),
    ...(restoredFileHistory
      ? { fileHistorySnapshots: restoredFileHistory }
      : {}),
    initialTurn: turnStateValue.initialTurn,
    backgroundNotificationTaskIds: turnStateValue.backgroundNotificationTaskIds,
  };
  const replay = managedReplayPage(records, input.replay);
  return {
    sessionId: input.sessionId,
    filePath: input.filePath,
    startTime: input.startTime,
    lastUpdated: input.lastUpdated,
    runtime,
    executionEngine: input.executionEngine,
    ...(replay ? { replay } : {}),
  };
}

export interface SessionLiveRestoreProjection
  extends SessionSourcesRestoreState {
  sessionId: string;
  startTime: string;
  lastUpdated: string;
  replay?: SessionRestoreReplayPage;
  artifactSnapshot?: RebuiltSessionArtifactSnapshot;
  goalRecords?: GoalRecoveryRecord[];
  goalRecoverySourceUuid?: string;
}

interface RestoreProjectionReadOptions {
  validateFirstRecord?: (record: ChatRecord) => boolean | Promise<boolean>;
  signal?: AbortSignal;
}

interface LastUserPromptReadOptions {
  preferCache?: boolean;
  signal?: AbortSignal;
  allowSidecarWrite?: boolean;
  validateFirstRecord?: (
    record: Pick<ChatRecord, 'sessionId' | 'cwd'>,
  ) => boolean | Promise<boolean>;
}

interface LastUserPromptSnapshot {
  lastUserPromptAt?: string;
  firstRecordOwner?: Pick<ChatRecord, 'sessionId' | 'cwd'>;
}

interface SessionTranscriptFileIdentity {
  dev: number;
  ino: number;
}

interface RecordSegment {
  offset: number;
  length: number;
  sequence: number;
  fragmentIndex: number;
}

interface CachedPhysicalLine {
  offset: number;
  length: number;
  records: ChatRecord[];
}

interface PhysicalRecordHint {
  uuid: string;
  parentUuid: string | null;
  type: TranscriptRecordInput['type'];
  subtype?: TranscriptRecordInput['subtype'];
}

interface AggregatedRecordReadContext {
  handle: fsp.FileHandle;
  scheduler: CooperativeReadScheduler;
  lineCache: { value?: CachedPhysicalLine };
  preloadedRecords?: Map<string, ChatRecord>;
}

interface UuidIndexEntry {
  parentUuid: string | null;
  lastUserPromptAt?: string;
  sessionIdMatchesFile: boolean;
  type: ChatRecord['type'];
  subtype?: TranscriptRecordInput['subtype'];
  inherited: boolean;
  sideTaskSource: boolean;
  apiHistoryCompressionCandidate: boolean;
  resumeTokenCountsCandidate: boolean;
  attributionSnapshotCandidate: boolean;
  uiTelemetryCandidate: boolean;
  goalRecoveryCandidate: boolean;
  turnHint: SessionTurnRecordHint;
  navigationKind?: SessionTranscriptNavigationTurnKind;
  navigationOrdinal?: number;
  navigationTextSuppressed: boolean;
  assistantPreviewCandidate: boolean;
  turnResultPromptId?: string;
  daemonPromptId?: string;
  segments: RecordSegment[];
}

interface TranscriptNavigationTurnHint {
  turnId: string;
  replayPosition: number;
  kind: SessionTranscriptNavigationTurnKind;
  promptId?: string;
  finalAssistantRecordId?: string;
}

interface TranscriptIndex {
  executionEngine: SessionExecutionEngineState;
  filePath: string;
  fileIdentity: SessionTranscriptFileIdentity;
  snapshotSize: number;
  leafUuid: string;
  firstRecordUuid: string;
  physicalRecords: PhysicalRecordHint[];
  sourceReadComplete: boolean;
  runtimeUuids: string[];
  replayUuids: string[];
  navigationTurns: TranscriptNavigationTurnHint[];
  goalStatePositions: number[];
  gaps: HistoryGap[];
  restoreStartTime: string;
  startTime: string;
  lastUpdated: string;
  byUuid: Map<string, UuidIndexEntry>;
  branchPointsByAssistantUuid: ReadonlyMap<string, string>;
  /**
   * Present when the index was projected rather than scanned from the file.
   * Such an index must not reach the index cache: its byte estimate does not
   * account for these records.
   *
   * 日本語
   * 索引がファイル走査ではなく投影（projection）で作られた場合に存在する。
   * そのような索引は索引キャッシュに入れてはならない: バイト見積もりがこれらのレコードを
   * 考慮していないため。
   */
  projectedRecords?: ReadonlyMap<string, ChatRecord>;
}

interface CacheEntry {
  expiresAt: number;
  byteSize?: number;
  value?: TranscriptIndex;
  pending?: Promise<TranscriptIndex>;
  task?: SharedAbortableTask<TranscriptIndex>;
  hookTurns?: Map<
    string,
    Pick<HookTurnPage, 'executions' | 'summary' | 'coverage'>
  >;
}

const INDEX_CACHE_MAX_ENTRIES = 32;
const INDEX_CACHE_MAX_BYTES = 64 * 1024 * 1024;
// Refusing indexes above the shared budget outright made every page of a
// large session reparse the whole JSONL (#17889): the one session that most
// needs the cache could never enter it. Oversized indexes get their own
// bounded budget instead, so the shared byte budget keeps capping
// small-session retention exactly as before while a large session's index
// survives across requests. Worst-case byte retention is the sum of both
// budgets. Still O(snapshot) per page: an index estimated above this cap
// (dense short records reach it well below the file-size cap), and a session
// refused while the class is full — refusal keeps the resident indexes
// instead of thrashing between them. The 32-entry count cap stays global, so
// an oversized entry can take a slot a warm small index held (at most three
// oversized entries fit the class budget).
//
// 日本語
// 共有予算を超える索引を一律に拒否していた頃は、大きなセッションの全ページが JSONL 全体を
// 再解析していた（#17889）: キャッシュを最も必要とするセッションが決して入れなかった。
// そこで大きすぎる索引には別枠の上限付き予算を与え、共有バイト予算は従来どおり小さな
// セッションの保持量を制限しつつ、大きなセッションの索引はリクエストをまたいで生き残れるようにした。
// 最悪の保持バイト数は両予算の合計。それでも次の場合はページごとに O(スナップショット) になる:
// この上限を超えると見積もられた索引（短いレコードが密集すると、ファイルサイズ上限よりずっと
// 手前で到達する）と、枠が満杯の間に拒否されたセッション（拒否することで、索引同士の入れ替わり
// （thrashing）を避けて常駐中の索引を守る）。32 件のエントリ数上限は全体共通なので、大きな
// エントリが温まった小さな索引の枠を奪うこともある（大きなエントリは枠予算に最大 3 件まで入る）。
const INDEX_CACHE_OVERSIZED_MAX_BYTES = 256 * 1024 * 1024;
// Hard refusal ceiling for dense-record index builds, decoupled from the
// 256 MiB cache-admission budget so terse 60-120 MiB transcripts continue to
// serve uncached (as on base) while extreme multi-million-record dense files
// still fail closed before exhausting a 1 GiB heap.
// 密集レコードの索引構築に対するハードな拒否上限。256 MiB のキャッシュ受け入れ予算とは
// 切り離されており、簡潔な 60〜120 MiB のトランスクリプトは（base と同様に）キャッシュなしで
// 提供し続けつつ、数百万レコード級の極端に密なファイルは 1 GiB のヒープを使い切る前に
// 安全側に失敗（fail closed）させる。
export const SESSION_TRANSCRIPT_MAX_INDEX_ESTIMATE_BYTES = 512 * 1024 * 1024;
const INDEX_CACHE_TTL_MS = 5 * 60 * 1000;
const INDEX_ENTRY_BASE_BYTES = 256;
const INDEX_SEGMENT_BYTES = 64;
const INDEX_STRING_BYTES = 2;
const INDEX_HINT_BASE_BYTES = 64;
const INDEX_CONTAINER_BASE_BYTES = 64;
const INDEX_CONTAINER_SLOT_BYTES = 8;
const INDEX_MAP_ENTRY_BYTES = 48;
const READ_CHUNK_SIZE = 64 * 1024;
const COOPERATIVE_READ_BYTE_BUDGET = 2 * 1024 * 1024;
const COOPERATIVE_READ_TIME_BUDGET_MS = 8;
const CURSOR_HMAC_KEY_BYTES = 32;
const CURSOR_HMAC_KEY_FILENAME = 'session-transcript-cursor-key';
const SESSION_TRANSCRIPT_SESSION_ID_PATTERN = /^[0-9a-fA-F-]{32,36}$/;

const debugLogger = createDebugLogger('SESSION_TRANSCRIPT');

function recordRestoreStage(stage: string, startedAt: number): void {
  const durationMs = Math.round((performance.now() - startedAt) * 100) / 100;
  if (Number.isFinite(durationMs) && durationMs >= 0) {
    addDaemonRequestAttribute(
      `qwen-code.daemon.session_restore.${stage}_ms`,
      durationMs,
    );
  }
}

function recordRestoreIndexAttributes(index: TranscriptIndex): void {
  addDaemonRequestAttribute(
    'qwen-code.daemon.session_restore.transcript_bytes',
    index.snapshotSize,
  );
  addDaemonRequestAttribute(
    'qwen-code.daemon.session_restore.records_indexed',
    index.byUuid.size,
  );
  addDaemonRequestAttribute(
    'qwen-code.daemon.session_restore.active_records',
    index.runtimeUuids.length,
  );
}

function selectedRecordBytes(
  index: TranscriptIndex,
  uuids: Iterable<string>,
): number {
  const offsets = new Set<number>();
  let bytes = 0;
  for (const uuid of uuids) {
    const entry = index.byUuid.get(uuid);
    if (!entry) continue;
    for (const segment of entry.segments) {
      if (offsets.has(segment.offset)) continue;
      offsets.add(segment.offset);
      bytes += segment.length;
    }
  }
  return bytes;
}

function recordRestoreSelectionAttributes(
  index: TranscriptIndex,
  selectedUuids: ReadonlySet<string>,
  replayUuids: ReadonlySet<string>,
): void {
  addDaemonRequestAttribute(
    'qwen-code.daemon.session_restore.selected_records',
    selectedUuids.size,
  );
  addDaemonRequestAttribute(
    'qwen-code.daemon.session_restore.selected_bytes',
    selectedRecordBytes(index, selectedUuids),
  );
  addDaemonRequestAttribute(
    'qwen-code.daemon.session_restore.replay_records',
    replayUuids.size,
  );
  addDaemonRequestAttribute(
    'qwen-code.daemon.session_restore.replay_bytes',
    selectedRecordBytes(index, replayUuids),
  );
}

const indexCache = new Map<string, CacheEntry>();

interface IncrementalIndexState {
  branchPointRecords: Map<string, BranchPointRecord>;
  executionEngine: SessionExecutionEngineAccumulatorSnapshot;
  firstRecordTimestamp?: string;
  rawStartTime?: string;
  loopEstimatedBytes: number;
  prefixSha256: string;
  endsWithNewline: boolean;
}

// Retained alongside cached indexes only while accounted within the entry's
// budget class; uncached indexes release their pending state automatically.
// キャッシュ済み索引と一緒に保持されるのは、エントリの予算クラス内で計上されている間だけ。
// キャッシュされない索引は保留中の状態を自動的に解放する。
// 【補足】WeakMap はキー（索引オブジェクト）が GC されれば値も解放される。Java の WeakHashMap に近い。
// IncrementalIndexState は「前回どこまで読んだか」（prefixSha256 等）を保持し、追記分だけの増分構築に使う。
const incrementalIndexStates = new WeakMap<
  TranscriptIndex,
  IncrementalIndexState
>();
const pendingIncrementalIndexStates = new WeakMap<
  TranscriptIndex,
  IncrementalIndexState
>();

const PREFIX_HASH_CHUNK_BYTES = 256 * 1024;
const MAX_TAIL_HASH_BUFFER_BYTES = 1024 * 1024;
const DEFAULT_MAX_CONCURRENT_TRANSCRIPT_BUILDS = 2;

export type TranscriptIndexBuildModeEvent = {
  filePath: string;
  mode: 'full' | 'incremental';
  startOffset: number;
  snapshotSize: number;
};

export type TranscriptReadStreamBytesEvent = {
  filePath: string;
  startOffset: number;
  bytesRead: number;
};

export type PromptTimeScanModeEvent = {
  filePath: string;
  mode:
    | 'sidecar_exact'
    | 'sidecar_tail'
    | 'index_cache'
    | 'lightweight_scan'
    | 'managed_scan';
  startOffset: number;
  snapshotSize: number;
};

interface SharedAbortableTask<T> {
  readonly promise: Promise<T>;
  readonly aborted: () => boolean;
  attach(signal?: AbortSignal): Promise<T>;
}

// 【補足】複数の呼び出し元で 1 つの非同期処理（索引構築など）を共有するための仕組み。
// attach(signal) で待機者を登録し、各待機者は自分の AbortSignal で個別に離脱できる。
// 待機者が 0 になった時点で処理が未完了なら内部 AbortController で実処理自体を中断する
// （誰も結果を待っていない重い構築を無駄に続けないため）。
function createSharedAbortableTask<T>(
  run: (signal: AbortSignal) => Promise<T>,
  onAllAborted?: () => void,
): SharedAbortableTask<T> {
  const controller = new AbortController();
  let waiters = 0;
  let settled = false;
  const promise = run(controller.signal).finally(() => {
    settled = true;
  });
  // Detaching every waiter via AbortSignal can leave the underlying run to
  // reject with AbortError after no caller is listening.
  // AbortSignal で全待機者が離脱すると、誰も聞いていない状態で実処理が AbortError で
  // reject し得る（未処理 reject 警告を防ぐため catch しておく）。
  promise.catch(() => undefined);

  const abortIfAbandoned = (reason?: unknown) => {
    if (waiters > 0 || settled || controller.signal.aborted) return;
    controller.abort(
      reason ?? new DOMException('No active transcript waiters', 'AbortError'),
    );
    onAllAborted?.();
  };

  const attach = (signal?: AbortSignal): Promise<T> => {
    if (signal?.aborted) {
      abortIfAbandoned(signal.reason);
      return Promise.reject(signal.reason);
    }
    waiters += 1;
    return new Promise<T>((resolve, reject) => {
      let done = false;
      const finish = (cb: () => void) => {
        if (done) return;
        done = true;
        signal?.removeEventListener('abort', onAbort);
        waiters -= 1;
        if (waiters === 0) {
          abortIfAbandoned(signal?.reason);
        }
        cb();
      };
      const onAbort = () => {
        finish(() => reject(signal?.reason));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      promise.then(
        (value) => finish(() => resolve(value)),
        (error: unknown) => finish(() => reject(error)),
      );
    });
  };

  return {
    promise,
    aborted: () => controller.signal.aborted,
    attach,
  };
}

// 【補足】索引のフル構築を同時に走らせる数を制限するセマフォ（既定 2）。acquire() は解放関数
// （release）を返す Promise。待機中に signal が中断されれば待ち行列から外して reject する。
class TranscriptBuildSemaphore {
  private active = 0;
  private readonly waiters: Array<{
    resolve: (release: () => void) => void;
    reject: (error: unknown) => void;
    signal?: AbortSignal;
    onAbort?: () => void;
  }> = [];

  private limit(): number {
    return (
      maxConcurrentTranscriptBuildsForTest ??
      DEFAULT_MAX_CONCURRENT_TRANSCRIPT_BUILDS
    );
  }

  acquire(signal?: AbortSignal): Promise<() => void> {
    signal?.throwIfAborted();
    if (this.active < this.limit()) {
      this.active += 1;
      return Promise.resolve(this.makeRelease());
    }
    return new Promise<() => void>((resolve, reject) => {
      const waiter: (typeof this.waiters)[number] = {
        resolve,
        reject,
        signal,
      };
      if (signal) {
        const onAbort = () => {
          const index = this.waiters.indexOf(waiter);
          if (index >= 0) this.waiters.splice(index, 1);
          reject(signal.reason);
        };
        waiter.onAbort = onAbort;
        signal.addEventListener('abort', onAbort, { once: true });
      }
      this.waiters.push(waiter);
    });
  }

  stats(): { active: number; queued: number } {
    return { active: this.active, queued: this.waiters.length };
  }

  private makeRelease(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active = Math.max(0, this.active - 1);
      this.drain();
    };
  }

  private drain(): void {
    while (this.active < this.limit() && this.waiters.length > 0) {
      const next = this.waiters.shift()!;
      if (next.signal && next.onAbort) {
        next.signal.removeEventListener('abort', next.onAbort);
      }
      if (next.signal?.aborted) {
        next.reject(next.signal.reason);
        continue;
      }
      this.active += 1;
      next.resolve(this.makeRelease());
    }
  }
}

const transcriptBuildSemaphore = new TranscriptBuildSemaphore();

interface LastUserPromptCacheEntry {
  fileIdentity: SessionTranscriptFileIdentity;
  size: number;
  lastUpdated: string;
  snapshot: Promise<LastUserPromptSnapshot>;
  task?: SharedAbortableTask<LastUserPromptSnapshot>;
  pendingSidecar?: Omit<SessionPromptTimeSidecar, 'version'>;
}

const lastUserPromptScopes = new Map<
  string,
  Map<string, LastUserPromptCacheEntry>
>();
const lastUserPromptUpdates = new Map<string, object>();
const LAST_USER_PROMPT_CACHE_MAX_ENTRIES = 100_000;

function promptTimeScope(filePath: string, workspaceCwd: string) {
  const key = JSON.stringify([path.dirname(filePath), workspaceCwd]);
  let entries = lastUserPromptScopes.get(key);
  if (!entries) entries = new Map();
  lastUserPromptScopes.delete(key);
  lastUserPromptScopes.set(key, entries);
  while (lastUserPromptScopes.size > 64) {
    lastUserPromptScopes.delete(lastUserPromptScopes.keys().next().value!);
  }
  return entries;
}

function trimPromptTimeScopes(): void {
  let count = [...lastUserPromptScopes.values()].reduce(
    (sum, entries) => sum + entries.size,
    0,
  );
  while (count > LAST_USER_PROMPT_CACHE_MAX_ENTRIES) {
    const oldest = lastUserPromptScopes.keys().next().value!;
    count -= lastUserPromptScopes.get(oldest)!.size;
    lastUserPromptScopes.delete(oldest);
  }
}
// Per-workspace HMAC signing keys are cached for the daemon's lifetime (keyed by
// key-file path). Rotating a key file externally therefore requires a daemon
// restart to take effect — the only in-process invalidation is the corrupt
// (wrong-length) key replacement in readCursorHmacKey. This is acceptable: the
// key protects cursor integrity across workspaces, not against a local adversary
// who can already read the key file next to the transcripts it signs.
//
// 日本語
// ワークスペースごとの HMAC 署名鍵は daemon の生存期間中キャッシュされる（鍵ファイルのパスがキー）。
// そのため鍵ファイルを外部から差し替えても反映には daemon の再起動が必要 — プロセス内での
// 唯一の無効化は readCursorHmacKey における破損（長さ不正）鍵の置き換えだけ。これは許容範囲:
// 鍵はワークスペース間でのカーソル完全性を守るためのもので、署名対象のトランスクリプトの隣にある
// 鍵ファイルを既に読めるローカルの攻撃者に対する防御ではない。
// 【補足】以下の *ForTest 変数はテストから上限値やフックを差し替えるための注入点（本番では undefined）。
const cursorHmacKeys = new Map<string, Buffer>();
let indexCacheMaxBytesForTest: number | undefined;
let indexCacheOversizedMaxBytesForTest: number | undefined;
let maxIndexEstimateBytesForTest: number | undefined;
let availableHeapBudgetForTest: number | undefined;
let maxLineBytesForTest: number | undefined;
let maxAllReplayBytesForTest: number | undefined;
let expandedPageBytesForTest: number | undefined;
let cooperativeReadByteBudgetForTest: number | undefined;
let cooperativeReadTimeBudgetMsForTest: number | undefined;
let cooperativeYieldHookForTest: (() => void) | undefined;
let selectedLineReadHookForTest:
  | ((offset: number, length: number) => void | Promise<void>)
  | undefined;
let indexBuildCompleteHookForTest:
  | ((filePath: string) => void | Promise<void>)
  | undefined;
let maxConcurrentTranscriptBuildsForTest: number | undefined;
let indexBuildModeHookForTest:
  | ((event: TranscriptIndexBuildModeEvent) => void)
  | undefined;
let promptTimeScanModeHookForTest:
  | ((event: PromptTimeScanModeEvent) => void)
  | undefined;
let readStreamBytesHookForTest:
  | ((event: TranscriptReadStreamBytesEvent) => void)
  | undefined;
let maxPromptTailRecordsForTest: number | undefined;

class CooperativeReadScheduler {
  private processedBytes = 0;
  private startedAt = performance.now();

  async afterUnit(sourceBytes: number, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    this.processedBytes += sourceBytes;
    const byteBudget =
      cooperativeReadByteBudgetForTest ?? COOPERATIVE_READ_BYTE_BUDGET;
    const timeBudgetMs =
      cooperativeReadTimeBudgetMsForTest ?? COOPERATIVE_READ_TIME_BUDGET_MS;
    if (
      this.processedBytes < byteBudget &&
      performance.now() - this.startedAt < timeBudgetMs
    ) {
      return;
    }

    cooperativeYieldHookForTest?.();
    await new Promise<void>((resolve) => setImmediate(resolve));
    signal?.throwIfAborted();
    this.processedBytes = 0;
    this.startedAt = performance.now();
  }
}

function getExpandedPageBytes(): number {
  return expandedPageBytesForTest ?? SESSION_TRANSCRIPT_MAX_EXPANDED_PAGE_BYTES;
}

function projectBranchPointParts(record: ChatRecord): Part[] {
  return ((record.message?.parts ?? []) as unknown[]).flatMap((rawPart) => {
    const projected: Part[] = [];
    if (rawPart === null || typeof rawPart !== 'object') return projected;
    const part = rawPart as Part;
    if (part.functionCall) {
      projected.push({
        functionCall: {
          ...(part.functionCall.id !== undefined
            ? { id: part.functionCall.id }
            : {}),
          ...(part.functionCall.name !== undefined
            ? { name: part.functionCall.name }
            : {}),
        },
      });
    }
    if (part.functionResponse) {
      projected.push({
        functionResponse: {
          ...(part.functionResponse.id !== undefined
            ? { id: part.functionResponse.id }
            : {}),
          ...(part.functionResponse.name !== undefined
            ? { name: part.functionResponse.name }
            : {}),
        },
      });
    }
    if (
      record.type === 'assistant' &&
      part.thought !== true &&
      typeof part.text === 'string' &&
      part.text.trim().length > 0
    ) {
      projected.push({ text: 'visible' });
    }
    return projected;
  });
}

function projectBranchPointRecord(record: ChatRecord): BranchPointRecord {
  const parts = projectBranchPointParts(record);
  const checkpointPayload =
    record.subtype === 'branch_checkpoint'
      ? parseBranchCheckpointPayload(record.systemPayload)
      : undefined;
  return {
    uuid: record.uuid,
    parentUuid: record.parentUuid,
    type: record.type,
    ...(record.subtype !== undefined ? { subtype: record.subtype } : {}),
    ...(parts.length > 0 ? { message: { parts } } : {}),
    ...(checkpointPayload !== undefined
      ? { systemPayload: checkpointPayload }
      : {}),
  };
}

function appendBranchPointRecord(
  records: Map<string, BranchPointRecord>,
  record: ChatRecord,
): void {
  const projected = projectBranchPointRecord(record);
  const existing = records.get(record.uuid);
  if (!existing) {
    records.set(record.uuid, projected);
    return;
  }
  const parts = [
    ...(existing.message?.parts ?? []),
    ...(projected.message?.parts ?? []),
  ];
  // Duplicate uuids merge strictly first-wins for identity fields, matching
  // the byUuid index and fragment aggregation, so the reader never advertises
  // a branch marker that the first-wins fork path cannot honor.
  // 重複 uuid は byUuid 索引やフラグメント集約と同じく、識別用フィールドについては厳密に
  // 「最初が勝つ（first-wins）」で統合する。これによりリーダーが、first-wins のフォーク経路で
  // 実現できない分岐マーカーを提示することがなくなる。
  records.set(record.uuid, {
    ...existing,
    ...(parts.length > 0 ? { message: { parts } } : {}),
  });
}

function makeSessionTranscriptNotFoundError(
  sessionId: string,
): NodeJS.ErrnoException {
  const error = new Error(
    `ENOENT: no such file or directory, open '${sessionId}.jsonl'`,
  ) as NodeJS.ErrnoException;
  error.code = 'ENOENT';
  error.errno = -2;
  error.syscall = 'open';
  return error;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFileMissingError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'ENOENT'
  );
}

function isAttributionSnapshotCandidate(record: ChatRecord): boolean {
  return (
    record.subtype === 'attribution_snapshot' &&
    isObjectRecord(record.systemPayload) &&
    'snapshot' in record.systemPayload
  );
}

function isRestoreUiTelemetryCandidate(record: ChatRecord): boolean {
  if (record.type !== 'system' || record.subtype !== 'ui_telemetry') {
    return false;
  }
  const uiEvent = (record.systemPayload as UiTelemetryRecordPayload | undefined)
    ?.uiEvent;
  return isObjectRecord(uiEvent) && !isLifecycleUiTelemetryEvent(uiEvent);
}

function isFiniteNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

// Windows derives `Stats.ino` from a 64-bit file index that routinely exceeds
// 2^53, so a safe-integer check would reject every cursor there. Above 2^53 the
// value loses precision, so file identity on Windows is approximate; a bigint
// stat would be the durable fix. Byte offsets (snapshotSize/position) are still
// arithmetic operands and stay safe-integer via isFiniteNonNegativeInteger.
// Windows では `Stats.ino` が 64 ビットのファイルインデックスから導出され、2^53 を
// 日常的に超えるため、safe-integer チェックではそこで全カーソルが拒否されてしまう。2^53 を
// 超える値は精度が落ちるので、Windows でのファイル同一性は近似的になる（恒久対策は bigint の stat）。
// バイトオフセット（snapshotSize/position）は算術演算に使うため、引き続き
// isFiniteNonNegativeInteger で safe-integer を要求する。
function isFiniteNonNegativeFileId(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function cursorPayload(
  state: SessionTranscriptCursorState,
): Record<string, unknown> {
  return {
    v: state.v,
    sessionId: state.sessionId,
    fileIdentity: {
      dev: state.fileIdentity.dev,
      ino: state.fileIdentity.ino,
    },
    snapshotSize: state.snapshotSize,
    position: state.position,
    ...(state.direction === 'backward' ? { direction: 'backward' } : {}),
    leafUuid: state.leafUuid,
    startTime: state.startTime,
    lastUpdated: state.lastUpdated,
    ...(state.replay !== undefined ? { replay: state.replay } : {}),
  };
}

function snapshotPayload(
  state: SessionTranscriptSnapshotState,
): Record<string, unknown> {
  return {
    v: state.v,
    kind: state.kind,
    sessionId: state.sessionId,
    fileIdentity: {
      dev: state.fileIdentity.dev,
      ino: state.fileIdentity.ino,
    },
    snapshotSize: state.snapshotSize,
    leafUuid: state.leafUuid,
    startTime: state.startTime,
    lastUpdated: state.lastUpdated,
  };
}

function getCursorHmacKeyPath(workspaceCwd: string): string {
  // This key binds cursors to one workspace and prevents remote cursor
  // tampering or cross-workspace replay. It is not intended to protect against
  // a local user who can already read the project directory and transcripts.
  // この鍵はカーソルを 1 つのワークスペースに結び付け、リモートからのカーソル改ざんやワークスペース
  // 間での再利用（replay）を防ぐ。プロジェクトディレクトリやトランスクリプトを既に読めるローカル
  // ユーザーに対する防御は意図していない。
  return path.join(
    new Storage(workspaceCwd).getProjectDir(),
    CURSOR_HMAC_KEY_FILENAME,
  );
}

function readCursorHmacKey(keyPath: string): Buffer | undefined {
  try {
    const key = Buffer.from(
      fs.readFileSync(keyPath, 'utf8').trim(),
      'base64url',
    );
    if (key.length === CURSOR_HMAC_KEY_BYTES) {
      return key;
    }
    debugLogger.warn(
      `invalid cursor signing key at ${keyPath}; replacing persisted key`,
    );
    return undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
}

function writeCursorHmacKey(keyPath: string, key: Buffer): Buffer {
  const encoded = `${key.toString('base64url')}\n`;
  fs.mkdirSync(path.dirname(keyPath), { recursive: true, mode: 0o700 });
  try {
    const fd = fs.openSync(keyPath, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, encoded, 'utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      const existing = readCursorHmacKey(keyPath);
      if (existing) {
        return existing;
      }
      fs.writeFileSync(keyPath, encoded, { encoding: 'utf8', mode: 0o600 });
    } else {
      throw error;
    }
  }
  return key;
}

function getCursorHmacKey(workspaceCwd: string): Buffer {
  const keyPath = getCursorHmacKeyPath(workspaceCwd);
  const cached = cursorHmacKeys.get(keyPath);
  if (cached) return cached;
  const key =
    readCursorHmacKey(keyPath) ??
    writeCursorHmacKey(keyPath, crypto.randomBytes(CURSOR_HMAC_KEY_BYTES));
  cursorHmacKeys.set(keyPath, key);
  return key;
}

function signCursorPayloadWithKey(
  payload: Record<string, unknown>,
  key: Uint8Array,
): string {
  return crypto
    .createHmac('sha256', key)
    .update(JSON.stringify(payload))
    .digest('base64url');
}

function hasValidCursorMacWithKey(
  payload: Record<string, unknown>,
  mac: string,
  key: Uint8Array,
): boolean {
  const expected = Buffer.from(signCursorPayloadWithKey(payload, key), 'utf8');
  const actual = Buffer.from(mac, 'utf8');
  return (
    expected.length === actual.length &&
    crypto.timingSafeEqual(expected, actual)
  );
}

function encodeCursorState(
  state: SessionTranscriptCursorState,
  key: Uint8Array,
): string {
  const payload = cursorPayload(state);
  return Buffer.from(
    JSON.stringify({
      ...payload,
      mac: signCursorPayloadWithKey(payload, key),
    }),
    'utf8',
  ).toString('base64url');
}

function decodeCursorState(
  cursor: string,
  key: Uint8Array,
): SessionTranscriptCursorState {
  try {
    const decoded = Buffer.from(cursor, 'base64url').toString('utf8');
    const parsed = JSON.parse(decoded) as unknown;
    if (!isObjectRecord(parsed)) {
      throw new InvalidSessionTranscriptCursorError();
    }
    const fileIdentity = parsed['fileIdentity'];
    if (
      parsed['v'] !== SESSION_TRANSCRIPT_CURSOR_VERSION ||
      typeof parsed['sessionId'] !== 'string' ||
      !isObjectRecord(fileIdentity) ||
      !isFiniteNonNegativeFileId(fileIdentity['dev']) ||
      !isFiniteNonNegativeFileId(fileIdentity['ino']) ||
      !isFiniteNonNegativeInteger(parsed['snapshotSize']) ||
      !isFiniteNonNegativeInteger(parsed['position']) ||
      (parsed['direction'] !== undefined &&
        parsed['direction'] !== 'backward') ||
      typeof parsed['leafUuid'] !== 'string' ||
      typeof parsed['startTime'] !== 'string' ||
      typeof parsed['lastUpdated'] !== 'string' ||
      typeof parsed['mac'] !== 'string'
    ) {
      debugLogger.debug('cursor decode failed: invalid payload shape');
      throw new InvalidSessionTranscriptCursorError();
    }
    const state = {
      v: SESSION_TRANSCRIPT_CURSOR_VERSION,
      sessionId: parsed['sessionId'],
      fileIdentity: {
        dev: fileIdentity['dev'],
        ino: fileIdentity['ino'],
      },
      snapshotSize: parsed['snapshotSize'],
      position: parsed['position'],
      ...(parsed['direction'] === 'backward'
        ? { direction: 'backward' as const }
        : {}),
      leafUuid: parsed['leafUuid'],
      startTime: parsed['startTime'],
      lastUpdated: parsed['lastUpdated'],
      ...(parsed['replay'] !== undefined ? { replay: parsed['replay'] } : {}),
    };
    if (!hasValidCursorMacWithKey(cursorPayload(state), parsed['mac'], key)) {
      debugLogger.debug(
        `cursor decode failed: mac mismatch session=${state.sessionId} ` +
          `position=${state.position} snapshotSize=${state.snapshotSize}`,
      );
      throw new InvalidSessionTranscriptCursorError();
    }
    debugLogger.debug(
      `cursor decoded session=${state.sessionId} position=${state.position} ` +
        `snapshotSize=${state.snapshotSize}`,
    );
    return state;
  } catch (error) {
    if (error instanceof InvalidSessionTranscriptCursorError) {
      throw error;
    }
    debugLogger.debug(
      `cursor decode failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    throw new InvalidSessionTranscriptCursorError();
  }
}

function encodeSnapshotState(
  state: SessionTranscriptSnapshotState,
  key: Uint8Array,
): string {
  const payload = snapshotPayload(state);
  return Buffer.from(
    JSON.stringify({
      ...payload,
      mac: signCursorPayloadWithKey(payload, key),
    }),
    'utf8',
  ).toString('base64url');
}

function decodeSnapshotState(
  snapshot: string,
  key: Uint8Array,
): SessionTranscriptSnapshotState {
  try {
    const parsed = JSON.parse(
      Buffer.from(snapshot, 'base64url').toString('utf8'),
    ) as unknown;
    if (!isObjectRecord(parsed)) {
      throw new InvalidSessionTranscriptCursorError();
    }
    const fileIdentity = parsed['fileIdentity'];
    if (
      parsed['v'] !== SESSION_TRANSCRIPT_TURN_INDEX_VERSION ||
      parsed['kind'] !== 'turn_index' ||
      typeof parsed['sessionId'] !== 'string' ||
      !isObjectRecord(fileIdentity) ||
      !isFiniteNonNegativeFileId(fileIdentity['dev']) ||
      !isFiniteNonNegativeFileId(fileIdentity['ino']) ||
      !isFiniteNonNegativeInteger(parsed['snapshotSize']) ||
      typeof parsed['leafUuid'] !== 'string' ||
      typeof parsed['startTime'] !== 'string' ||
      typeof parsed['lastUpdated'] !== 'string' ||
      typeof parsed['mac'] !== 'string'
    ) {
      throw new InvalidSessionTranscriptCursorError();
    }
    const state: SessionTranscriptSnapshotState = {
      v: SESSION_TRANSCRIPT_TURN_INDEX_VERSION,
      kind: 'turn_index',
      sessionId: parsed['sessionId'],
      fileIdentity: {
        dev: fileIdentity['dev'],
        ino: fileIdentity['ino'],
      },
      snapshotSize: parsed['snapshotSize'],
      leafUuid: parsed['leafUuid'],
      startTime: parsed['startTime'],
      lastUpdated: parsed['lastUpdated'],
    };
    if (!hasValidCursorMacWithKey(snapshotPayload(state), parsed['mac'], key)) {
      throw new InvalidSessionTranscriptCursorError();
    }
    return state;
  } catch (error) {
    if (error instanceof InvalidSessionTranscriptCursorError) throw error;
    throw new InvalidSessionTranscriptCursorError();
  }
}

// 【補足】外部から渡された HMAC 鍵でカーソル/スナップショット文字列を署名・検証するコーデック。
// 指定しない場合 SessionTranscriptReader は encode/decodeSessionTranscriptCursor() 等を通じて
// ワークスペースの鍵ファイル（getCursorHmacKey()）を使う。
// packages/cli/src/serve/routes/session.ts で派生鍵から生成されている。
export class SessionTranscriptCursorCodec {
  private readonly key: Buffer;

  constructor(key: Uint8Array) {
    if (key.byteLength !== CURSOR_HMAC_KEY_BYTES) {
      throw new RangeError(
        `Transcript cursor signing key must be ${CURSOR_HMAC_KEY_BYTES} bytes`,
      );
    }
    this.key = Buffer.from(key);
  }

  encode(state: SessionTranscriptCursorState): string {
    return encodeCursorState(state, this.key);
  }

  decode(cursor: string): SessionTranscriptCursorState {
    return decodeCursorState(cursor, this.key);
  }

  encodeSnapshot(state: SessionTranscriptSnapshotState): string {
    return encodeSnapshotState(state, this.key);
  }

  decodeSnapshot(snapshot: string): SessionTranscriptSnapshotState {
    return decodeSnapshotState(snapshot, this.key);
  }
}

export function encodeSessionTranscriptCursor(
  state: SessionTranscriptCursorState,
  workspaceCwd: string,
): string {
  return encodeCursorState(state, getCursorHmacKey(workspaceCwd));
}

export function decodeSessionTranscriptCursor(
  cursor: string,
  workspaceCwd: string,
): SessionTranscriptCursorState {
  return decodeCursorState(cursor, getCursorHmacKey(workspaceCwd));
}

export function encodeSessionTranscriptSnapshot(
  state: SessionTranscriptSnapshotState,
  workspaceCwd: string,
): string {
  return encodeSnapshotState(state, getCursorHmacKey(workspaceCwd));
}

export function decodeSessionTranscriptSnapshot(
  snapshot: string,
  workspaceCwd: string,
): SessionTranscriptSnapshotState {
  return decodeSnapshotState(snapshot, getCursorHmacKey(workspaceCwd));
}

function normalizeLimit(limit: number | undefined): number {
  if (limit === undefined) return SESSION_TRANSCRIPT_DEFAULT_LIMIT;
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > SESSION_TRANSCRIPT_MAX_LIMIT
  ) {
    throw new RangeError(
      `Transcript limit must be an integer from 1 to ${SESSION_TRANSCRIPT_MAX_LIMIT}`,
    );
  }
  return limit;
}

function normalizeMaxBytes(maxBytes: number | undefined): number | undefined {
  if (maxBytes === undefined) return undefined;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw new RangeError(
      'Transcript page byte limit must be a positive integer',
    );
  }
  return maxBytes;
}

function navigationDisplayText(text: string, systemPayload: unknown): string {
  const stripped = stripGeneratedAttachmentTokens(text, systemPayload);
  return isUserPromptSubmitContextPartText(stripped) ? '' : stripped;
}

export function navigationKindForRecord(
  record: ChatRecord,
): SessionTranscriptNavigationTurnKind | undefined {
  if (record.type !== 'user') return undefined;
  if (
    record.subtype === 'goal_runtime' ||
    record.subtype === 'notification' ||
    record.subtype === 'mid_turn_user_message' ||
    record.subtype === 'agent_mention' ||
    record.subtype === 'agent_message'
  ) {
    return undefined;
  }
  if (record.subtype === 'cron') {
    const payload = isObjectRecord(record.systemPayload)
      ? record.systemPayload
      : undefined;
    const displayText =
      typeof payload?.['displayText'] === 'string'
        ? navigationDisplayText(payload['displayText'], record.systemPayload)
        : '';
    return displayText.trim().length > 0 ? 'scheduled' : undefined;
  }

  const projection = projectUserTranscriptForDisplay(record);
  const displayText =
    projection.displayText === undefined
      ? undefined
      : navigationDisplayText(projection.displayText, record.systemPayload);
  const hasVisibleText =
    displayText !== undefined
      ? displayText.trim().length > 0
      : projection.parts.some(
          (part) =>
            isObjectRecord(part) &&
            typeof part['text'] === 'string' &&
            part['text'].trim().length > 0 &&
            !isUserPromptSubmitContextPartText(part['text']),
        );
  const hasVisibleAttachment =
    projection.parts.some((part) => {
      if (!isObjectRecord(part) || !isObjectRecord(part['inlineData'])) {
        return false;
      }
      const inlineData = part['inlineData'];
      return (
        typeof inlineData['data'] === 'string' &&
        typeof inlineData['mimeType'] === 'string' &&
        inlineData['mimeType'].startsWith('image/')
      );
    }) ||
    (isObjectRecord(record.systemPayload) &&
      Array.isArray(record.systemPayload['attachmentReferences']) &&
      record.systemPayload['attachmentReferences'].some(
        (reference) =>
          isObjectRecord(reference) &&
          (reference['type'] === 'image' || reference['type'] === 'resource') &&
          typeof reference['attachmentId'] === 'string' &&
          typeof reference['mimeType'] === 'string' &&
          typeof reference['size'] === 'number',
      ));
  if (!hasVisibleText && !hasVisibleAttachment) return undefined;
  return record.subtype === 'realtime_message' ? 'realtime' : 'prompt';
}

function isAssistantPreviewCandidate(record: ChatRecord): boolean {
  return (
    record.type === 'assistant' &&
    (record.message?.parts ?? []).some(
      (part) =>
        isObjectRecord(part) &&
        part['thought'] !== true &&
        typeof part['text'] === 'string' &&
        part['text'].trim().length > 0,
    )
  );
}

function compactPreviewText(text: string, maxCodePoints: number): string {
  const compacted = text.replace(/\s+/gu, ' ').trim();
  const codePoints = Array.from(compacted);
  if (codePoints.length <= maxCodePoints) return compacted;
  return `${codePoints.slice(0, maxCodePoints - 1).join('')}…`;
}

function projectNavigationLabel(
  record: ChatRecord,
  kind: SessionTranscriptNavigationTurnKind,
): string {
  const payload = isObjectRecord(record.systemPayload)
    ? record.systemPayload
    : undefined;
  let text = '';
  if (kind === 'scheduled') {
    if (typeof payload?.['displayText'] === 'string') {
      text = navigationDisplayText(
        payload['displayText'],
        record.systemPayload,
      );
    }
  } else {
    const projection = projectUserTranscriptForDisplay(record);
    const projectedText =
      projection.displayText === undefined
        ? projection.parts
            .flatMap((part) =>
              isObjectRecord(part) &&
              typeof part['text'] === 'string' &&
              !isUserPromptSubmitContextPartText(part['text'])
                ? [part['text']]
                : [],
            )
            .join(' ')
        : projection.displayText;
    text = navigationDisplayText(projectedText, record.systemPayload);
  }
  const label = compactPreviewText(text, 160);
  if (label.length > 0) return label;
  return kind === 'scheduled'
    ? 'Scheduled prompt'
    : kind === 'realtime'
      ? 'Realtime message'
      : 'Prompt';
}

function projectNavigationDetail(record: ChatRecord): string | undefined {
  const detail = compactPreviewText(
    stripGeneratedAttachmentTokens(
      (record.message?.parts ?? [])
        .flatMap((part) =>
          isObjectRecord(part) &&
          part['thought'] !== true &&
          typeof part['text'] === 'string'
            ? [part['text']]
            : [],
        )
        .join(' '),
      record.systemPayload,
    ),
    240,
  );
  return detail.length > 0 ? detail : undefined;
}

function recordSegmentBytes(index: TranscriptIndex, uuid: string): number {
  const entry = index.byUuid.get(uuid);
  return (
    entry?.segments.reduce((total, segment) => total + segment.length, 0) ?? 0
  );
}

function selectPageUuids(
  index: TranscriptIndex,
  position: number,
  limit: number,
  maxBytes: number | undefined,
): string[] {
  const candidates = index.replayUuids.slice(position, position + limit);
  if (maxBytes === undefined) return candidates;

  const selected: string[] = [];
  let selectedBytes = 0;
  for (const uuid of candidates) {
    const bytes = recordSegmentBytes(index, uuid);
    // A single aggregate record may itself exceed the budget; it cannot be
    // split, so always take at least one record or pagination dead-ends.
    // 集約済みの単一レコード自体が予算を超えることがあるが、分割はできないので、必ず 1 レコードは
    // 取る。そうしないとページングが行き詰まる。
    if (selected.length > 0 && selectedBytes + bytes > maxBytes) break;
    selected.push(uuid);
    selectedBytes += bytes;
  }
  return selected;
}

function selectAnchoredPageUuids(
  index: TranscriptIndex,
  sessionId: string,
  targetPosition: number,
  limit: number,
  maxBytes: number | undefined,
): { uuids: string[]; startPosition: number } {
  const base = selectPageUuids(index, targetPosition, limit, maxBytes);
  const floor = Math.max(0, targetPosition - limit);
  const candidate = findReplayBoundaryAtOrBefore(
    index,
    targetPosition,
    floor,
    isReplayPageStart,
  );
  if (
    candidate === targetPosition ||
    !isReplayPageStart(index, index.replayUuids[candidate]!)
  ) {
    return { uuids: base, startPosition: targetPosition };
  }

  const expanded = [
    ...index.replayUuids.slice(candidate, targetPosition),
    ...base,
  ];
  const expansionByteBudget =
    maxBytes === undefined
      ? getExpandedPageBytes()
      : Math.min(2 * maxBytes, getExpandedPageBytes());
  if (
    backwardPageBytesFit(
      index,
      candidate,
      candidate + expanded.length,
      expansionByteBudget,
    )
  ) {
    return { uuids: expanded, startPosition: candidate };
  }

  debugLogger.debug(
    `anchored boundary expansion skipped session=${sessionId} ` +
      `target=${index.replayUuids[targetPosition]!} reason=byte-budget`,
  );
  return { uuids: base, startPosition: targetPosition };
}

// User-role records the turn loop persists mid-turn. Replay renders them
// as inline messages, not turn boundaries (see projectUserRecord in
// transcript-replay), so turn alignment and page starts must pass over
// them. realtime_message is deliberately absent: a realtime user record is
// a genuine user turn start even though it is not a page start (see
// isReplayPageStart).
// ターンループがターンの途中で永続化する user ロールのレコード。再生ではこれらをターン境界ではなく
// インラインのメッセージとして描画する（transcript-replay の projectUserRecord を参照）ので、
// ターン境界合わせやページ開始の判定ではこれらを読み飛ばす必要がある。realtime_message は意図的に
// 含めていない: リアルタイムの user レコードは、ページ開始ではないものの本物のユーザーターンの開始で
// ある（isReplayPageStart を参照）。
// 【補足】`satisfies` は値の型を変えずに「この型に適合するか」だけをコンパイル時に検査する TS 構文。
// ここでは各文字列が ChatRecord['subtype'] の有効な値であることを保証している（Java には無い仕組み）。
const REPLAY_MID_TURN_USER_SUBTYPES: ReadonlySet<string> = new Set([
  'goal_runtime',
  'notification',
  'cron',
  'mid_turn_user_message',
  // Session multi-agent records render inline and never open a turn.
  // セッションのマルチエージェント関連レコードはインライン表示され、ターンを開始しない。
  'agent_mention',
  'agent_message',
] satisfies ReadonlyArray<NonNullable<ChatRecord['subtype']>>);

export function isReplayTurnStartType(
  type: ChatRecord['type'] | undefined,
  subtype: string | undefined,
): boolean {
  return (
    type === 'user' &&
    (subtype === undefined || !REPLAY_MID_TURN_USER_SUBTYPES.has(subtype))
  );
}

function isReplayTurnStart(index: TranscriptIndex, uuid: string): boolean {
  const entry = index.byUuid.get(uuid);
  return isReplayTurnStartType(entry?.type, entry?.subtype);
}

// A backward page can safely start at a replay turn start or at the
// assistant record owning any following tool results. The turn loop
// persists one assistant record per model response and records each tool
// run's results as one contiguous batch before the next assistant record,
// so the nearest matching assistant below a tool_result run owns it.
// Realtime conversation records are the exception: they interleave at
// wall-clock time and own no tool results, so the walk must pass through
// them instead of splitting the pair.
// 後方ページを安全に開始できるのは、再生上のターン開始か、後続のツール結果を所有する assistant
// レコードである。ターンループはモデル応答 1 回につき assistant レコードを 1 つ永続化し、各ツール実行の
// 結果を次の assistant レコードの前に 1 つの連続したバッチとして記録するので、tool_result の列の
// 下にある最も近い該当 assistant がそれを所有している。リアルタイム会話のレコードは例外: 実時間に
// 沿って割り込み、ツール結果を所有しないので、ペアを分断しないよう辿る処理はそれらを通り過ぎる必要がある。
function isReplayPageStart(index: TranscriptIndex, uuid: string): boolean {
  const entry = index.byUuid.get(uuid);
  return (
    entry?.subtype !== 'realtime_message' &&
    (entry?.type === 'assistant' ||
      isReplayTurnStartType(entry?.type, entry?.subtype))
  );
}

// Walk backward from `from` toward the nearest item matching `isBoundary`,
// never below `floor`. The returned index is a boundary only if one exists
// within the bound; otherwise it is `floor` itself, so callers must re-check
// the result. Shared by the uuid-indexed reader and the record-array
// selectors (ACP bulk replay) so the walk/floor/accept policy lives in one
// place.
// `from` から `isBoundary` に一致する最も近い要素に向かって後ろへ辿る。`floor` より下には行かない。
// 返されるインデックスは、範囲内に境界が存在する場合にだけ境界であり、そうでなければ `floor` そのもの
// なので、呼び出し元は結果を再チェックしなければならない。uuid 索引ベースのリーダーとレコード配列の
// セレクター（ACP の一括再生）で共有し、辿り方・下限・採用の方針を 1 箇所にまとめている。
// 【補足】<T> はジェネリクス（Java と同様）。ArrayLike<T> は length と数値インデックスを持つ配列風の型。
export function findBoundaryAtOrBefore<T>(
  items: ArrayLike<T>,
  from: number,
  floor: number,
  isBoundary: (item: T) => boolean,
): number {
  let candidate = from;
  while (candidate > floor && !isBoundary(items[candidate]!)) {
    candidate--;
  }
  return candidate;
}

function findReplayBoundaryAtOrBefore(
  index: TranscriptIndex,
  from: number,
  floor: number,
  isBoundary: (index: TranscriptIndex, uuid: string) => boolean,
): number {
  return findBoundaryAtOrBefore(index.replayUuids, from, floor, (uuid) =>
    isBoundary(index, uuid),
  );
}

function backwardPageBytesFit(
  index: TranscriptIndex,
  start: number,
  end: number,
  budget: number,
): boolean {
  let total = 0;
  for (let i = start; i < end; i++) {
    total += recordSegmentBytes(index, index.replayUuids[i]!);
    if (total > budget) return false;
  }
  return true;
}

// True when the first tool_result in [start, end) lost its owning call
// below `start`, i.e. the selection begins mid-pair. Only the first result
// needs checking: later results belong to calls at or after it, all inside
// the page once the first pair is whole.
// [start, end) 内の最初の tool_result が、それを所有する呼び出しを `start` より下に失っている
// （つまり選択がペアの途中から始まっている）ときに true。チェックが必要なのは最初の結果だけ:
// 後続の結果はそれ以降の呼び出しに属し、最初のペアが揃っていればすべてページ内にある。
function selectionOrphansToolResult(
  index: TranscriptIndex,
  start: number,
  end: number,
): boolean {
  for (let i = start; i < end; i++) {
    if (index.byUuid.get(index.replayUuids[i]!)?.type !== 'tool_result') {
      continue;
    }
    for (let owner = i - 1; owner >= start; owner--) {
      if (isReplayPageStart(index, index.replayUuids[owner]!)) return false;
    }
    return true;
  }
  return false;
}

// Selects one backward page. Worst case the page holds 3 * limit records:
// the requested window, one turn-alignment window, and one pair-extension
// window. Each expansion is additionally capped at one extra byte budget —
// a bounded multiple of the soft `maxBytes` budget, clamped to the hard
// page ceiling — so chained pages stay bounded relative to the caller's
// budget instead of jumping straight to the ceiling.
// 後方ページを 1 つ選択する。最悪の場合ページは 3 * limit 件のレコードを持つ: 要求ウィンドウ、
// ターン境界合わせ用のウィンドウ 1 つ、ペア拡張用のウィンドウ 1 つ。各拡張はさらに追加のバイト予算
// 1 つ分に制限される — 緩い `maxBytes` 予算の一定倍で、ページのハード上限で頭打ちにしたもの —
// これにより連続するページは、いきなり上限まで飛ぶのではなく呼び出し元の予算に比例した範囲に収まる。
// 【補足】処理の流れ:
//   1. position から limit 件さかのぼった範囲を基本ウィンドウとし、ターン開始に揃える。
//   2. maxBytes を超えない範囲で新しい側から古い側へレコードを選ぶ（最低 1 件）。
//   3. 選択開始をターン境界に揃える拡張（バイト予算内に限る）。
//   4. ツール呼び出し/結果のペアが分断されていれば所有 assistant まで拡張。
//   戻り値の nextPosition が次の後方ページの開始位置になる。
function selectBackwardPageUuids(
  index: TranscriptIndex,
  sessionId: string,
  position: number,
  limit: number,
  maxBytes: number | undefined,
): { uuids: string[]; nextPosition: number } {
  if (position === 0) return { uuids: [], nextPosition: 0 };
  // One extra byte budget per expansion: enough to admit a small
  // over-budget turn or absorb a result batch whole, but bounded relative
  // to the caller's soft budget so chained pages cannot balloon to the
  // absolute ceiling.
  // 拡張 1 回ごとに追加のバイト予算を 1 つ与える: 予算を少し超えるターンを受け入れたり、結果バッチを
  // まるごと取り込んだりするには十分だが、呼び出し元の緩い予算に比例した範囲に制限されるので、
  // 連続するページが絶対上限まで膨らむことはない。
  // 【補足】maxBytes 指定時は min(2 * maxBytes, 拡張ページ上限)、未指定時は拡張ページ上限そのもの。
  const expansionByteBudget =
    maxBytes === undefined
      ? getExpandedPageBytes()
      : Math.min(2 * maxBytes, getExpandedPageBytes());

  let start = Math.max(0, position - limit);
  for (let i = start; i < position; i++) {
    if (isReplayTurnStart(index, index.replayUuids[i]!)) {
      start = i;
      break;
    }
  }
  // Turn-boundary alignment may expand the page past the requested window,
  // but never without bound: a transcript dominated by a single long turn
  // (e.g. one in-flight prompt with thousands of records) would otherwise
  // turn EVERY backward page into the whole transcript — ignoring `limit`
  // and making anchor-based pagination dead-end at the file head. Allow at
  // most one extra window (`limit` records) of expansion, and only when it
  // reaches a real boundary: otherwise keep the requested window so pages
  // inside a long turn stay `limit` records, not `2 * limit`.
  // ターン境界合わせにより要求ウィンドウを超えてページが広がることはあるが、無制限ではない:
  // 1 つの長いターンが大半を占めるトランスクリプト（例: 数千レコードを持つ進行中の 1 プロンプト）では、
  // そうしないと「すべての」後方ページがトランスクリプト全体になり、`limit` を無視したうえ、
  // アンカーベースのページングがファイル先頭で行き詰まる。拡張は最大で 1 ウィンドウ（`limit` 件）分
  // までとし、それも実際の境界に到達する場合に限る: そうでなければ要求ウィンドウのままにして、
  // 長いターン内のページを `2 * limit` 件ではなく `limit` 件に保つ。
  const expansionFloor = Math.max(0, position - 2 * limit);
  const expandedStart = findReplayBoundaryAtOrBefore(
    index,
    start,
    expansionFloor,
    isReplayTurnStart,
  );
  if (isReplayTurnStart(index, index.replayUuids[expandedStart]!)) {
    start = expandedStart;
  }

  let selectedStart = position;
  let selectedBytes = 0;
  for (let i = position - 1; i >= start; i--) {
    const uuid = index.replayUuids[i]!;
    const bytes = recordSegmentBytes(index, uuid);
    // Always take at least one record so backward pagination cannot
    // dead-end.
    // 後方ページングが行き詰まらないよう、必ず 1 レコードは取る。
    if (
      selectedStart < position &&
      maxBytes !== undefined &&
      selectedBytes + bytes > maxBytes
    ) {
      break;
    }
    selectedStart = i;
    selectedBytes += bytes;
  }

  // Turn-alignment expansion admits a whole turn even when it overshoots
  // the soft `maxBytes` budget, but never past the expansion byte budget:
  // a page the workspace route cannot serialize would fail at its response
  // cap and dead-end backward pagination at this anchor on every retry.
  // ターン境界合わせの拡張は、緩い `maxBytes` 予算を超えてもターン全体を取り込むが、拡張用の
  // バイト予算を超えることはない: workspace ルートがシリアライズできないページはレスポンス上限で
  // 失敗し、何度再試行してもこのアンカーで後方ページングが行き詰まってしまうため。
  const logTurnExpansionSkipped = (reason: string): void => {
    debugLogger.debug(
      `backward turn expansion skipped session=${sessionId} ` +
        `start=${index.replayUuids[selectedStart]!} reason=${reason}`,
    );
  };
  let alignedToReplayBoundary = false;
  for (let i = selectedStart; i < position; i++) {
    if (isReplayTurnStart(index, index.replayUuids[i]!)) {
      selectedStart = i;
      alignedToReplayBoundary = true;
      break;
    }
  }
  if (alignedToReplayBoundary && selectedStart > 0) {
    const previousTurnStart = findReplayBoundaryAtOrBefore(
      index,
      selectedStart - 1,
      -1,
      isReplayTurnStart,
    );
    if (previousTurnStart < 0) {
      // No earlier turn start anywhere: the file head is the only boundary
      // below. Absorb the leading prefix only when it lies inside the same
      // record and byte budgets as every other expansion, so a long
      // synthetic prefix cannot balloon the page past the 3 * limit worst
      // case.
      // それより前にターン開始がどこにも無い: 下にある境界はファイル先頭だけ。先頭部分を取り込むのは、
      // 他のすべての拡張と同じレコード数・バイト予算の範囲内に収まる場合だけとし、長い合成
      // プレフィックスによってページが最悪ケースの 3 * limit を超えて膨らまないようにする。
      if (
        expansionFloor === 0 &&
        backwardPageBytesFit(index, 0, position, expansionByteBudget)
      ) {
        selectedStart = 0;
      } else {
        logTurnExpansionSkipped(
          expansionFloor === 0 ? 'byte-budget' : 'record-budget',
        );
      }
    }
  } else if (!alignedToReplayBoundary) {
    // Expansion only pays off when it reaches a turn boundary; otherwise
    // keep the limit/maxBytes-respecting selection.
    // 拡張が意味を持つのはターン境界に到達する場合だけ。そうでなければ limit/maxBytes を守った
    // 選択のままにする。
    const candidate = findReplayBoundaryAtOrBefore(
      index,
      selectedStart,
      expansionFloor,
      isReplayTurnStart,
    );
    if (isReplayTurnStart(index, index.replayUuids[candidate]!)) {
      if (
        backwardPageBytesFit(index, candidate, position, expansionByteBudget)
      ) {
        selectedStart = candidate;
      } else {
        logTurnExpansionSkipped('byte-budget');
      }
    }
  }

  // Backward replay finalizes each page independently, so a page boundary
  // between a tool call and its persisted result would render the completed
  // call as failed ("result missing") on the older page and the result as an
  // orphan block on the newer one. When the selection starts mid-pair,
  // extend the page down to the owning assistant record (or turn boundary)
  // so the pair stays on a single page. The extension runs only when a
  // tool_result in the selection actually lost its call: system records and
  // mid-turn user records are not page starts either, but walking further
  // down gains nothing when there is no pair to keep together. The walk is
  // bounded to one window below the selection: one assistant record can own
  // an arbitrarily long contiguous tool_result run (a persisted parallel
  // batch), and an uncapped walk would balloon the page far past `limit` —
  // reintroducing the unbounded growth this function exists to cap. The
  // budget covers only the records the extension adds beyond the owner —
  // the selection above already respected `maxBytes`, and the owner itself
  // is exempt the way the selection loop exempts its forced first record,
  // so a single oversized owner (which the next page would force-take
  // anyway) cannot fail the check by construction and split the pair.
  // Records between the owner and the selection — a result batch — still
  // count against the budget; an extension that would absorb more than the
  // budget keeps the bounded selection, accepting a mid-pair boundary in
  // that edge. The skip is logged so such a report stays diagnosable
  // without re-deriving the budget arithmetic.
  //
  // 日本語
  // 後方への再生は各ページを独立に確定させるので、ツール呼び出しと永続化されたその結果の間に
  // ページ境界があると、古いページでは完了済みの呼び出しが失敗（"result missing"）として、新しい
  // ページでは結果が孤立したブロックとして描画されてしまう。選択がペアの途中から始まる場合は、
  // ペアが 1 ページに収まるよう、所有する assistant レコード（またはターン境界）までページを下へ
  // 広げる。この拡張は、選択内の tool_result が実際に呼び出しを失った場合にだけ行う: system レコードや
  // ターン途中の user レコードもページ開始ではないが、まとめるべきペアが無ければさらに下へ辿っても
  // 得るものはない。辿る範囲は選択の下 1 ウィンドウ分に制限する: 1 つの assistant レコードが任意に長い
  // 連続した tool_result の列（永続化された並列バッチ）を所有し得るので、無制限に辿るとページが
  // `limit` をはるかに超えて膨らみ、この関数が抑えるために存在する無制限な増大を再び招く。予算が
  // 対象とするのは、拡張で所有者以外に追加されるレコードだけ — 上の選択は既に `maxBytes` を守っており、
  // 所有者自身は選択ループが強制的に取る最初のレコードを免除するのと同様に免除される。そのため 1 つの
  // 大きすぎる所有者（次のページでどうせ強制的に取られる）が構造上チェックに失敗してペアを分断する
  // ことはない。所有者と選択の間のレコード（結果バッチ）は引き続き予算に計上される。予算を超えて
  // 取り込むことになる拡張は、制限された選択のままとし、その端のケースではペア途中の境界を許容する。
  // スキップはログに残すので、そうした報告があっても予算計算を再導出せずに診断できる。
  if (
    selectedStart > 0 &&
    selectionOrphansToolResult(index, selectedStart, position)
  ) {
    const pairFloor = Math.max(0, selectedStart - limit);
    const pairStart = findReplayBoundaryAtOrBefore(
      index,
      selectedStart,
      pairFloor,
      isReplayPageStart,
    );
    if (!isReplayPageStart(index, index.replayUuids[pairStart]!)) {
      debugLogger.debug(
        `backward pair extension skipped session=${sessionId} ` +
          `start=${index.replayUuids[selectedStart]!} reason=record-budget`,
      );
    } else if (
      !backwardPageBytesFit(
        index,
        pairStart + 1,
        selectedStart,
        expansionByteBudget,
      )
    ) {
      debugLogger.debug(
        `backward pair extension skipped session=${sessionId} ` +
          `start=${index.replayUuids[selectedStart]!} reason=byte-budget`,
      );
    } else {
      selectedStart = pairStart;
    }
  }

  return {
    uuids: index.replayUuids.slice(selectedStart, position),
    nextPosition: selectedStart,
  };
}

function fileIdentityFromStats(stats: fs.Stats): SessionTranscriptFileIdentity {
  return { dev: stats.dev, ino: stats.ino };
}

// `ino: 0` (FAT/exFAT, some SMB mounts) is not proof that two stats describe
// the same file, but it is not treated as unverifiable here the way
// `FileReadCache` and the writer lease treat it. Those two compare identities
// that can belong to *different* files — a global `dev:ino` cache key, and an
// open handle against the path it was opened from — so a zero-inode match
// there is a false positive with real consequences.
//
// This reader only ever compares the same session's transcript path against
// itself across time, and the cursor carries a content-derived proof
// (`leafUuid` + `snapshotSize` + `lastUpdated`, all re-checked below) that
// already detects the replacement an inode comparison would catch. Refusing
// zero here bought nothing and broke pagination outright: `readPage` hands
// back a cursor built from the current identity, so on such a filesystem
// every continuation rejected the cursor the reader itself had just issued.
//
// Comparing the raw values still catches a zero/non-zero transition, which
// does mean the file changed.
//
// 日本語
// `ino: 0`（FAT/exFAT や一部の SMB マウント）は 2 つの stat が同じファイルを表す証拠にはならないが、
// ここでは `FileReadCache` や writer lease のように「検証不能」とは扱わない。あの 2 つが比較するのは
// *異なる* ファイルに属し得る同一性 — グローバルな `dev:ino` のキャッシュキーと、開いたハンドルと
// それを開いたパス — なので、そこでの inode 0 同士の一致は実害のある偽陽性になる。
//
// このリーダーが比較するのは、常に同じセッションのトランスクリプトパスの時間的な前後だけであり、
// カーソルは内容由来の証拠（`leafUuid` + `snapshotSize` + `lastUpdated`。いずれも後で再チェック
// される）を持っていて、inode 比較で検出できる置き換えは既にそれで検出できる。ここで 0 を拒否しても
// 得るものはなく、ページングを完全に壊していた: `readPage` は現在の同一性から作ったカーソルを返すので、
// そうしたファイルシステムでは、リーダー自身が発行した直後のカーソルを続きの要求がすべて拒否していた。
//
// 生の値の比較は 0 ⇔ 非 0 の遷移を引き続き検出し、それは実際にファイルが変わったことを意味する。
function sameFileIdentity(
  a: SessionTranscriptFileIdentity,
  b: SessionTranscriptFileIdentity,
): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

function makeCacheKey(
  filePath: string,
  fileIdentity: SessionTranscriptFileIdentity,
  snapshotSize: number,
  lastUpdated: string,
): string {
  // `lastUpdated` (file mtime) is part of the key so an in-place rewrite that
  // preserves the inode AND byte length (e.g. `rsync --inplace`, a redaction
  // pass) still invalidates the cached index instead of serving a stale one
  // whose byte offsets now point at different records.
  // `lastUpdated`（ファイルの mtime）をキーに含めることで、inode とバイト長の両方を保ったままの
  // その場書き換え（例: `rsync --inplace`、秘匿情報の削除処理）でもキャッシュ済み索引が無効になる。
  // そうしないと、バイトオフセットが別のレコードを指すようになった古い索引を返してしまう。
  return `${filePath}:${fileIdentity.dev}:${fileIdentity.ino}:${snapshotSize}:${lastUpdated}`;
}

function getIndexCacheMaxBytes(): number {
  return indexCacheMaxBytesForTest ?? INDEX_CACHE_MAX_BYTES;
}

function getIndexCacheOversizedMaxBytes(): number {
  return indexCacheOversizedMaxBytesForTest ?? INDEX_CACHE_OVERSIZED_MAX_BYTES;
}

function getMaxIndexEstimateBytes(): number {
  return (
    maxIndexEstimateBytesForTest ?? SESSION_TRANSCRIPT_MAX_INDEX_ESTIMATE_BYTES
  );
}

export function getSessionTranscriptMaxLineBytes(): number {
  return maxLineBytesForTest ?? SESSION_TRANSCRIPT_MAX_LINE_BYTES;
}

function getMaxAllReplayBytes(): number {
  return maxAllReplayBytesForTest ?? SESSION_TRANSCRIPT_MAX_ALL_REPLAY_BYTES;
}

function estimateStringBytes(value: unknown): number {
  return typeof value === 'string' && value.length > 0
    ? value.length * INDEX_STRING_BYTES
    : 0;
}

function estimatePhysicalRecordHintBytes(record: PhysicalRecordHint): number {
  return (
    INDEX_HINT_BASE_BYTES +
    estimateStringBytes(record.uuid) +
    estimateStringBytes(record.parentUuid) +
    estimateStringBytes(record.type) +
    estimateStringBytes(record.subtype)
  );
}

function estimateUuidIndexEntryBytes(
  uuid: string,
  entry: UuidIndexEntry,
): number {
  return (
    INDEX_ENTRY_BASE_BYTES +
    INDEX_HINT_BASE_BYTES * 2 +
    INDEX_MAP_ENTRY_BYTES +
    INDEX_CONTAINER_BASE_BYTES +
    entry.segments.length * INDEX_CONTAINER_SLOT_BYTES +
    estimateStringBytes(uuid) +
    estimateStringBytes(entry.parentUuid) +
    estimateStringBytes(entry.lastUserPromptAt) +
    estimateStringBytes(entry.type) +
    estimateStringBytes(entry.subtype) +
    estimateStringBytes(entry.navigationKind) +
    estimateStringBytes(entry.turnResultPromptId) +
    estimateStringBytes(entry.daemonPromptId) +
    estimateStringBytes(entry.turnHint.turnParentUuid) +
    estimateStringBytes(entry.turnHint.turnPromptId) +
    estimateStringBytes(entry.turnHint.turnDaemonPromptId) +
    estimateStringBytes(entry.turnHint.backgroundNotificationTaskId) +
    estimateStringBytes(entry.turnHint.hookTurn?.promptId) +
    estimateStringBytes(entry.turnHint.hookTurn?.parentUuid) +
    entry.segments.length * INDEX_SEGMENT_BYTES
  );
}

function estimateIndexCacheBytes(index: TranscriptIndex): number {
  let total =
    INDEX_ENTRY_BASE_BYTES +
    INDEX_CONTAINER_BASE_BYTES * 7 +
    (index.physicalRecords.length +
      index.runtimeUuids.length +
      index.replayUuids.length +
      index.navigationTurns.length +
      index.goalStatePositions.length +
      index.gaps.length) *
      INDEX_CONTAINER_SLOT_BYTES +
    estimateStringBytes(index.filePath) +
    estimateStringBytes(index.leafUuid) +
    estimateStringBytes(index.firstRecordUuid) +
    estimateStringBytes(index.restoreStartTime) +
    estimateStringBytes(index.startTime) +
    estimateStringBytes(index.lastUpdated);

  for (const record of index.physicalRecords) {
    total += estimatePhysicalRecordHintBytes(record);
  }

  for (const uuid of index.runtimeUuids) {
    total += estimateStringBytes(uuid);
  }
  for (const uuid of index.replayUuids) {
    total += estimateStringBytes(uuid);
  }
  total += index.goalStatePositions.length * 8;
  for (const gap of index.gaps) {
    total +=
      INDEX_ENTRY_BASE_BYTES +
      estimateStringBytes(gap.childUuid) +
      estimateStringBytes(gap.missingParentUuid);
  }
  for (const [uuid, entry] of index.byUuid) {
    total += estimateUuidIndexEntryBytes(uuid, entry);
  }
  for (const turn of index.navigationTurns) {
    total +=
      INDEX_HINT_BASE_BYTES +
      INDEX_CONTAINER_SLOT_BYTES +
      estimateStringBytes(turn.turnId) +
      estimateStringBytes(turn.kind) +
      estimateStringBytes(turn.promptId) +
      estimateStringBytes(turn.finalAssistantRecordId);
  }
  for (const [
    assistantUuid,
    checkpointUuid,
  ] of index.branchPointsByAssistantUuid) {
    total +=
      INDEX_ENTRY_BASE_BYTES +
      estimateStringBytes(assistantUuid) +
      estimateStringBytes(checkpointUuid);
  }

  return total;
}

function getIndexCacheBytes(): number {
  let total = 0;
  for (const entry of indexCache.values()) {
    total += entry.byteSize ?? 0;
  }
  return total;
}

// An entry's class follows the current shared budget, not the budget it was
// admitted under, so lowering the budget reclassifies and prunes consistently.
// エントリのクラスは受け入れ時の予算ではなく現在の共有予算に従う。そのため予算を下げると、
// 再分類と prune が一貫して行われる。
// 【補足】byteSize が共有予算を超えるエントリを oversized、それ以外を shared として合計する。
function getIndexCacheBytesByClass(): { shared: number; oversized: number } {
  const sharedBudget = getIndexCacheMaxBytes();
  let shared = 0;
  let oversized = 0;
  for (const entry of indexCache.values()) {
    if (!entry.byteSize) continue;
    if (entry.byteSize > sharedBudget) oversized += entry.byteSize;
    else shared += entry.byteSize;
  }
  return { shared, oversized };
}

// Whether growing a cached entry by extraBytes fits the budget class the
// entry belongs to AFTER the addition — the same class rule
// getIndexCacheBytesByClass and pruneCacheByteBudget apply to live entries.
// A shared entry whose projection or hook aggregate pushes it past the
// shared budget moves into the oversized class instead of being refused
// against a budget it no longer belongs to. When superseded snapshots of
// the same file block the target class (an old prefix whose retained
// projection holds it), they are reclaimed only if the addition fits after
// the reclaim — the same fit-before-evict judgment the admission doors use.
// current describes the file state the reclaim may trust: verified doors
// (the offer) pass the just-verified snapshot length, frozen-prefix growth
// (hook aggregates, projections decoded under a frozen cursor) passes a
// fresh stat of the live file, and a failed stat passes undefined so
// reclaim is skipped (only additions that already fit without reclaim are
// retained) rather than reclaiming blind. The entry being grown
// is excluded from the reclaim scan — under a frozen snapshot it can itself
// be shorter than the live file.
//
// 日本語
// キャッシュ済みエントリを extraBytes だけ増やしたとき、追加「後」にエントリが属する予算クラスに
// 収まるかを判定する — getIndexCacheBytesByClass と pruneCacheByteBudget が現役エントリに適用する
// のと同じクラス規則。投影やフック集約によって共有予算を超えた共有エントリは、もはや属さない予算に
// 対して拒否されるのではなく、oversized クラスへ移る。同じファイルの置き換え済みスナップショット
// （保持された投影がそれを支えている古いプレフィックス）が対象クラスを塞いでいる場合は、回収後に
// 追加分が収まるときに限り回収する — 受け入れ経路と同じ「収まるか判定してから追い出す」判断。
// current は回収が信頼してよいファイル状態を表す: 検証済みの経路（offer）は検証直後のスナップショット
// 長を渡し、固定プレフィックスの伸長（フック集約や、固定カーソルの下でデコードした投影）は現在の
// ファイルの新しい stat を渡し、stat 失敗時は undefined を渡して状況不明のまま回収するのではなく
// 回収を省略する（回収なしで既に収まる追加だけが保持される）。伸長対象のエントリ自身は回収の走査から
// 除外する — 固定スナップショットの下では、それ自体が現在のファイルより短いことがあるため。
function cacheAdditionFitsClassBudget(
  entry: CacheEntry,
  extraBytes: number,
  current: ReclaimContext | undefined,
): boolean {
  const sharedBudget = getIndexCacheMaxBytes();
  const currentBytes = entry.byteSize ?? 0;
  const totalBytes = currentBytes + extraBytes;
  const oversized = totalBytes > sharedBudget;
  const classBudget = oversized
    ? getIndexCacheOversizedMaxBytes()
    : sharedBudget;
  const classBytes = getIndexCacheBytesByClass();
  const classTotal = oversized ? classBytes.oversized : classBytes.shared;
  // The entry's current bytes already count toward its current class; when
  // the addition crosses the class boundary they move with it.
  // エントリの現在のバイト数は既に現在のクラスに計上されている。追加でクラスの境界をまたぐ場合は、
  // その分も一緒に移動する（新クラスでは合計バイト数を加算する）。
  const staysInClass = currentBytes > sharedBudget === oversized;
  const added = staysInClass ? extraBytes : totalBytes;
  if (classTotal + added <= classBudget) return true;
  const value = entry.value;
  if (!value) return false;
  const reclaimable = supersededSnapshotBytes(
    value.filePath,
    value.snapshotSize,
    value.lastUpdated,
    value.fileIdentity,
    current,
    oversized,
    entry,
  );
  if (classTotal - reclaimable + added > classBudget) return false;
  evictSupersededSnapshots(
    value.filePath,
    value.snapshotSize,
    value.lastUpdated,
    value.fileIdentity,
    current,
    oversized,
    entry,
  );
  return true;
}

function pruneCache(now = Date.now()): void {
  for (const [key, entry] of indexCache) {
    if (entry.expiresAt <= now) {
      indexCache.delete(key);
      debugLogger.debug(`index cache expired ${key}`);
    }
  }
  while (indexCache.size > INDEX_CACHE_MAX_ENTRIES) {
    // In-flight build placeholders hold no bytes and are bounded by their
    // own TTL; evicting one discards a completed index when its build
    // finishes (the stale-completion path returns it uncached). The count
    // cap stays authoritative over completed entries: skip placeholders
    // while their build is still awaited.
    // 構築中のプレースホルダーはバイトを持たず、自身の TTL で上限が決まっている。それを追い出すと、
    // 構築完了時に完成した索引が捨てられる（古い完了の経路がキャッシュせずに返す）。件数上限は
    // 完成済みエントリに対して強制力を保つ: 構築を待っている間はプレースホルダーをスキップする。
    // 【補足】Map の反復は挿入順なので、最初に見つかった value ありのエントリが最も古い（LRU）。
    let oldestValue: string | undefined;
    for (const [key, entry] of indexCache) {
      if (entry.value) {
        oldestValue = key;
        break;
      }
    }
    if (oldestValue === undefined) break;
    indexCache.delete(oldestValue);
    debugLogger.debug(`index cache evicted LRU ${oldestValue}`);
  }
  pruneCacheByteBudget(false);
  pruneCacheByteBudget(true);
}

// Evicts least-recently-used entries of one class until that class fits its
// own budget. The classes never evict each other by byte budget: an oversized
// index must not push warm small-session indexes out of the shared budget
// (#17889). The 32-entry count cap in pruneCache remains global.
// 1 つのクラスについて、そのクラスが自分の予算に収まるまで最も長く使われていない（LRU）エントリを
// 追い出す。バイト予算によってクラス同士が互いを追い出すことはない: 大きすぎる索引が、温まった
// 小さなセッションの索引を共有予算から押し出してはならない（#17889）。pruneCache の 32 件の
// エントリ数上限は全体共通のまま。
function pruneCacheByteBudget(oversizedClass: boolean): void {
  const sharedBudget = getIndexCacheMaxBytes();
  const budget = oversizedClass
    ? getIndexCacheOversizedMaxBytes()
    : sharedBudget;
  const inClass = (byteSize: number) =>
    byteSize > sharedBudget === oversizedClass;
  let total = 0;
  for (const entry of indexCache.values()) {
    if (entry.byteSize && inClass(entry.byteSize)) total += entry.byteSize;
  }
  while (total > budget) {
    let evicted = false;
    for (const [key, entry] of indexCache) {
      if (!entry.byteSize || !inClass(entry.byteSize)) continue;
      total -= entry.byteSize;
      indexCache.delete(key);
      debugLogger.debug(`index cache evicted by byte budget ${key}`);
      evicted = true;
      break;
    }
    if (!evicted) break;
  }
}

// The file state a reclaim decision may trust. verified means the incoming
// snapshot was just checked against the file (admission re-verification,
// offer assertion), so the unreachable clauses apply; a frozen-prefix
// growth caller only knows a fresh stat of the live file (verified false),
// and a failed stat leaves the context undefined.
// 回収（reclaim）の判断が信頼してよいファイル状態。verified は、受け入れようとしている
// スナップショットがファイルに対して検証された直後であること（受け入れ時の再検証、offer 時の
// アサーション）を意味し、その場合は到達不能の条件が適用される。固定プレフィックスの伸長を行う
// 呼び出し元は現在のファイルの新しい stat しか知らず（verified は false）、stat に失敗した場合は
// コンテキストが undefined になる。
type ReclaimContext = { size: number; verified: boolean };

// A snapshot of the same file that the incoming one supersedes, or that
// the current file state has left unreachable. The unreachable clauses
// need a verified current file state: a changed identity (the identity
// guard rejects their cursors, even when a backup restored an older
// mtime), a length beyond the current file (the size guard rejects them,
// even when a same-millisecond truncation kept the mtime), or an equal
// size at a different mtime (the mtime guard rejects them). Supersession
// itself is decided by length, never by mtime order: an in-place sync can
// append and then restore an older source timestamp, so a newer mtime
// does not make a shorter prefix live, and an older mtime does not make a
// longer index dead. Under the append-only read model a same-identity
// strictly shorter prefix is contained in the incoming snapshot and
// reclaimable fit-before-evict; a longer same-identity index still serves
// the frozen offsets and is protected. Frozen-prefix growth compares
// against the LIVE file length instead of the frozen snapshot: an
// in-place truncation during the frozen read can leave the current full
// index shorter than the frozen snapshot at the same identity, and that
// entry is the live index, not a historical prefix — only entries
// strictly shorter than the live file are reclaimable. Without a current
// state (failed stat) nothing is reclaimed and retention is refused.
//
// 日本語
// 受け入れようとしているスナップショットが置き換える（supersede）、または現在のファイル状態に
// よって到達不能になった、同じファイルのスナップショットかどうかを判定する。到達不能の条件には
// 検証済みの現在のファイル状態が必要: 同一性の変化（バックアップの復元で古い mtime に戻っても、
// 同一性ガードがそのカーソルを拒否する）、現在のファイルより長い長さ（同一ミリ秒内の切り詰めで
// mtime が保たれても、サイズガードが拒否する）、同じサイズで異なる mtime（mtime ガードが拒否する）。
// 置き換え関係そのものは mtime の順序ではなく常に長さで決める: その場での同期処理は追記してから
// 古いソースのタイムスタンプを復元することがあるので、mtime が新しいからといって短いプレフィックスが
// 現役になるわけではなく、mtime が古いからといって長い索引が無効になるわけでもない。追記専用の
// 読み取りモデルでは、同一性が同じで厳密に短いプレフィックスは受け入れ対象のスナップショットに
// 含まれており、「収まるか判定してから追い出す」方式で回収できる。同一性が同じでより長い索引は
// 固定オフセットをまだ提供しているので保護される。固定プレフィックスの伸長では、固定スナップショット
// ではなく「現在の」ファイル長と比較する: 固定読み取り中にその場で切り詰めが起きると、同じ同一性の
// まま現在の完全な索引が固定スナップショットより短くなることがあり、そのエントリは過去の
// プレフィックスではなく現在の索引である — 回収できるのは現在のファイルより厳密に短いエントリだけ。
// 現在の状態が無い（stat 失敗）場合は何も回収せず、保持を拒否する。
function isSupersededSnapshot(
  value: TranscriptIndex,
  filePath: string,
  snapshotSize: number,
  lastUpdated: string,
  fileIdentity: SessionTranscriptFileIdentity,
  current: ReclaimContext | undefined,
): boolean {
  if (value.filePath !== filePath) return false;
  const sameIdentity =
    value.fileIdentity.dev === fileIdentity.dev &&
    value.fileIdentity.ino === fileIdentity.ino;
  if (current?.verified) {
    if (!sameIdentity) return true;
    if (value.snapshotSize > current.size) return true;
    if (
      value.snapshotSize === snapshotSize &&
      value.lastUpdated !== lastUpdated
    ) {
      return true;
    }
    return value.snapshotSize < snapshotSize;
  }
  if (current) {
    // The live index always equals the current file length, so strictly
    // shorter entries are historical prefixes (or unreachable orphans of
    // a replaced file) regardless of identity; entries at or beyond the
    // current length may be the live index and are protected.
    // 現在使われている索引は常に現在のファイル長と等しいので、それより厳密に短いエントリは、
    // 同一性に関係なく過去のプレフィックス（または置き換えられたファイルの到達不能な孤児）である。
    // 現在の長さ以上のエントリは現在の索引である可能性があるので保護する。
    return value.snapshotSize < current.size;
  }
  return false;
}

// The bytes evictSupersededSnapshots would free, so admission can check the
// new snapshot fits after the reclaim before evicting anything.
// evictSupersededSnapshots が解放するはずのバイト数を返す。これにより受け入れ処理は、何かを
// 追い出す前に、回収後に新しいスナップショットが収まるかを確認できる。
function supersededSnapshotBytes(
  filePath: string,
  snapshotSize: number,
  lastUpdated: string,
  fileIdentity: SessionTranscriptFileIdentity,
  current: ReclaimContext | undefined,
  oversizedClass: boolean,
  exclude?: CacheEntry,
): number {
  const sharedBudget = getIndexCacheMaxBytes();
  let bytes = 0;
  for (const entry of indexCache.values()) {
    if (entry === exclude) continue;
    const value = entry.value;
    if (!value || !entry.byteSize) continue;
    if (entry.byteSize > sharedBudget !== oversizedClass) continue;
    if (
      isSupersededSnapshot(
        value,
        filePath,
        snapshotSize,
        lastUpdated,
        fileIdentity,
        current,
      )
    ) {
      bytes += entry.byteSize;
    }
  }
  return bytes;
}

// Evicts superseded snapshots of the same transcript when a newer one cannot
// be admitted: a superseded frozen prefix would otherwise hold the class
// budget and force every page of the live snapshot to reparse the whole
// JSONL. Frozen cursors to an evicted prefix rebuild on demand; eviction
// itself costs latency only, since page bodies are read from the live file
// at the frozen offsets whether or not the index is cached. That read model
// assumes append-only writes: an in-place rewrite followed by an append
// serves rewritten prefix bytes under a frozen cursor (see the design doc's
// Compatibility and limits section). Cross-class eviction is deliberately absent: freeing
// shared bytes does not admit an oversized index, and the class-full refusal
// keeps resident indexes instead of thrashing between them.
//
// 日本語
// 新しいスナップショットを受け入れられないとき、同じトランスクリプトの置き換え済みスナップショットを
// 追い出す: そうしないと置き換え済みの固定プレフィックスがクラス予算を占有し、現在のスナップショットの
// 全ページが JSONL 全体を再解析することになる。追い出されたプレフィックスへの固定カーソルは必要時に
// 再構築される。ページ本体は索引がキャッシュされているかどうかに関係なく固定オフセットで現在の
// ファイルから読まれるので、追い出し自体のコストはレイテンシだけである。この読み取りモデルは
// 追記専用（append-only）の書き込みを前提とする: その場書き換えの後に追記されると、書き換えられた
// プレフィックスのバイトが固定カーソルの下で返される（設計ドキュメントの Compatibility and limits
// 節を参照）。クラスをまたぐ追い出しは意図的に行わない: shared のバイトを空けても oversized の
// 索引は受け入れられず、クラス満杯時の拒否は索引同士の入れ替わり（thrashing）ではなく常駐中の
// 索引を守る。
function evictSupersededSnapshots(
  filePath: string,
  snapshotSize: number,
  lastUpdated: string,
  fileIdentity: SessionTranscriptFileIdentity,
  current: ReclaimContext | undefined,
  oversizedClass: boolean,
  exclude?: CacheEntry,
): boolean {
  const sharedBudget = getIndexCacheMaxBytes();
  let evicted = false;
  for (const [key, entry] of indexCache) {
    if (entry === exclude) continue;
    const value = entry.value;
    if (!value || !entry.byteSize) continue;
    if (entry.byteSize > sharedBudget !== oversizedClass) continue;
    if (
      !isSupersededSnapshot(
        value,
        filePath,
        snapshotSize,
        lastUpdated,
        fileIdentity,
        current,
      )
    ) {
      continue;
    }
    indexCache.delete(key);
    debugLogger.debug(`index cache evicted superseded snapshot ${key}`);
    evicted = true;
  }
  return evicted;
}

function estimateBranchPointRecordBytes(record: BranchPointRecord): number {
  let total =
    INDEX_HINT_BASE_BYTES +
    INDEX_MAP_ENTRY_BYTES +
    estimateStringBytes(record.uuid) +
    estimateStringBytes(record.parentUuid) +
    estimateStringBytes(record.type) +
    estimateStringBytes(record.subtype);
  if (isObjectRecord(record.systemPayload)) {
    total +=
      INDEX_HINT_BASE_BYTES +
      estimateStringBytes(
        typeof record.systemPayload['startExclusiveRecordUuid'] === 'string'
          ? record.systemPayload['startExclusiveRecordUuid']
          : undefined,
      ) +
      estimateStringBytes(
        typeof record.systemPayload['assistantRecordUuid'] === 'string'
          ? record.systemPayload['assistantRecordUuid']
          : undefined,
      );
  }
  const parts = record.message?.parts;
  if (parts) {
    total +=
      INDEX_CONTAINER_BASE_BYTES + parts.length * INDEX_CONTAINER_SLOT_BYTES;
    for (const part of parts) {
      total += INDEX_HINT_BASE_BYTES;
      if (part.functionCall) {
        total +=
          estimateStringBytes(part.functionCall.id) +
          estimateStringBytes(part.functionCall.name);
      }
      if (part.functionResponse) {
        total +=
          estimateStringBytes(part.functionResponse.id) +
          estimateStringBytes(part.functionResponse.name);
      }
    }
  }
  return total;
}

function estimateIncrementalIndexStateBytes(
  state: IncrementalIndexState,
): number {
  let total =
    INDEX_CONTAINER_BASE_BYTES +
    estimateStringBytes(state.prefixSha256) +
    estimateStringBytes(state.firstRecordTimestamp) +
    estimateStringBytes(state.rawStartTime) +
    estimateStringBytes(state.executionEngine.reason);
  for (const record of state.branchPointRecords.values()) {
    total += estimateBranchPointRecordBytes(record);
  }
  return total;
}

function resolveAdmissionSizeAndIncrementalState(index: TranscriptIndex): {
  byteSize: number;
  oversized: boolean;
  classBudget: number;
  incrementalState: IncrementalIndexState | undefined;
} {
  const baseBytes = estimateIndexCacheBytes(index);
  const sharedBudget = getIndexCacheMaxBytes();
  const oversizedBudget = getIndexCacheOversizedMaxBytes();
  const pendingState = pendingIncrementalIndexStates.get(index);
  if (pendingState) {
    const withIncremental =
      baseBytes + estimateIncrementalIndexStateBytes(pendingState);
    const baseOversized = baseBytes > sharedBudget;
    const withOversized = withIncremental > sharedBudget;
    const combinedBudget = withOversized ? oversizedBudget : sharedBudget;
    // Keep incremental continuation state inside the atomic admission size
    // unless adding it alone would cross the shared->oversized boundary or
    // exceed the entry's own class cap.
    // 増分構築の継続用状態は、それを加えただけで shared→oversized の境界をまたぐ場合や、エントリ
    // 自身のクラス上限を超える場合を除き、不可分な受け入れサイズに含めて保持する。
    if (baseOversized === withOversized && withIncremental <= combinedBudget) {
      return {
        byteSize: withIncremental,
        oversized: withOversized,
        classBudget: combinedBudget,
        incrementalState: pendingState,
      };
    }
  }
  const oversized = baseBytes > sharedBudget;
  return {
    byteSize: baseBytes,
    oversized,
    classBudget: oversized ? oversizedBudget : sharedBudget,
    incrementalState: undefined,
  };
}

function findExtendableBaseIndex(
  filePath: string,
  fileIdentity: SessionTranscriptFileIdentity,
  snapshotSize: number,
  now: number,
): { index: TranscriptIndex; state: IncrementalIndexState } | undefined {
  if (fileIdentity.ino === 0) return undefined;
  let best:
    | { index: TranscriptIndex; state: IncrementalIndexState }
    | undefined;
  for (const entry of indexCache.values()) {
    if (!entry.value || entry.expiresAt <= now) continue;
    const candidate = entry.value;
    if (
      candidate.filePath !== filePath ||
      candidate.projectedRecords !== undefined ||
      candidate.snapshotSize <= 0 ||
      candidate.snapshotSize >= snapshotSize ||
      !sameFileIdentity(candidate.fileIdentity, fileIdentity)
    ) {
      continue;
    }
    const state = incrementalIndexStates.get(candidate);
    if (!state || !state.endsWithNewline || state.prefixSha256.length === 0) {
      continue;
    }
    if (!best || candidate.snapshotSize > best.index.snapshotSize) {
      best = { index: candidate, state };
    }
  }
  return best;
}

async function verifyByteIsNewline(
  filePath: string,
  offset: number,
  signal?: AbortSignal,
): Promise<boolean> {
  signal?.throwIfAborted();
  if (offset < 0) return false;
  let handle: fsp.FileHandle;
  try {
    handle = await fsp.open(filePath, 'r');
  } catch (error) {
    if (isFileMissingError(error)) return false;
    throw error;
  }
  try {
    signal?.throwIfAborted();
    const buffer = Buffer.allocUnsafe(1);
    const { bytesRead } = await handle.read(buffer, 0, 1, offset);
    return bytesRead === 1 && buffer[0] === 0x0a;
  } finally {
    await handle.close();
  }
}

async function verifyPrefixSha256(
  filePath: string,
  prefixSize: number,
  expectedSha256: string,
  signal?: AbortSignal,
): Promise<crypto.Hash | undefined> {
  signal?.throwIfAborted();
  if (prefixSize <= 0 || expectedSha256.length !== 64) {
    return undefined;
  }
  const hash = crypto.createHash('sha256');
  const scheduler = new CooperativeReadScheduler();
  let bytesHashed = 0;
  let lastByte = -1;
  const stream = fs.createReadStream(filePath, {
    start: 0,
    end: prefixSize - 1,
    highWaterMark: PREFIX_HASH_CHUNK_BYTES,
  });
  const onAbort = () => {
    stream.destroy(
      signal?.reason instanceof Error
        ? signal.reason
        : new DOMException('Aborted', 'AbortError'),
    );
  };
  if (signal) {
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
  }
  try {
    for await (const chunk of stream) {
      signal?.throwIfAborted();
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (buffer.length > 0) {
        hash.update(buffer);
        bytesHashed += buffer.length;
        lastByte = buffer[buffer.length - 1]!;
      }
      await scheduler.afterUnit(buffer.length, signal);
    }
  } catch (error) {
    if (signal?.aborted) throw signal.reason;
    if (isFileMissingError(error)) return undefined;
    throw error;
  } finally {
    if (signal) signal.removeEventListener('abort', onAbort);
    stream.destroy();
  }
  if (bytesHashed !== prefixSize || lastByte !== 0x0a) {
    return undefined;
  }
  if (hash.copy().digest('hex') !== expectedSha256) {
    return undefined;
  }
  return hash;
}

async function updateHashFromRange(
  filePath: string,
  startOffset: number,
  endExclusive: number,
  hash: crypto.Hash,
  signal?: AbortSignal,
): Promise<boolean> {
  signal?.throwIfAborted();
  if (endExclusive <= startOffset) return true;
  const expectedLength = endExclusive - startOffset;
  const scheduler = new CooperativeReadScheduler();
  let bytesHashed = 0;
  const stream = fs.createReadStream(filePath, {
    start: startOffset,
    end: endExclusive - 1,
    highWaterMark: PREFIX_HASH_CHUNK_BYTES,
  });
  const onAbort = () => {
    stream.destroy(
      signal?.reason instanceof Error
        ? signal.reason
        : new DOMException('Aborted', 'AbortError'),
    );
  };
  if (signal) {
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
  }
  try {
    for await (const chunk of stream) {
      signal?.throwIfAborted();
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (buffer.length > 0) {
        hash.update(buffer);
        bytesHashed += buffer.length;
      }
      await scheduler.afterUnit(buffer.length, signal);
    }
  } catch (error) {
    if (signal?.aborted) throw signal.reason;
    if (isFileMissingError(error)) return false;
    throw error;
  } finally {
    if (signal) signal.removeEventListener('abort', onAbort);
    stream.destroy();
  }
  return bytesHashed === expectedLength;
}

async function forEachLineInSnapshot(
  filePath: string,
  snapshotSize: number,
  sessionId: string,
  onLine: (
    line: Buffer,
    offset: number,
    length: number,
  ) => boolean | void | Promise<boolean | void>,
  options: {
    startOffset?: number;
    signal?: AbortSignal;
    onRawChunk?: (chunk: Buffer) => void;
  } = {},
): Promise<void> {
  const startOffset = options.startOffset ?? 0;
  const signal = options.signal;
  signal?.throwIfAborted();
  if (snapshotSize <= startOffset) return;
  const maxLineBytes = getSessionTranscriptMaxLineBytes();
  const scheduler = new CooperativeReadScheduler();
  let pending: Buffer[] = [];
  let pendingLength = 0;
  let pendingOffset = startOffset;
  let streamOffset = startOffset;
  let stoppedEarly = false;
  const stream = fs.createReadStream(filePath, {
    start: startOffset,
    end: snapshotSize - 1,
    highWaterMark: READ_CHUNK_SIZE,
  });
  const onAbort = () => {
    stream.destroy(
      signal?.reason instanceof Error
        ? signal.reason
        : new DOMException('Aborted', 'AbortError'),
    );
  };
  if (signal) {
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
  }

  const makePendingLine = (): Buffer =>
    pending.length === 1 ? pending[0]! : Buffer.concat(pending, pendingLength);

  try {
    for await (const chunk of stream) {
      signal?.throwIfAborted();
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      options.onRawChunk?.(buffer);
      let lineStart = 0;
      while (lineStart < buffer.length) {
        const lineEnd = buffer.indexOf(0x0a, lineStart);
        if (lineEnd === -1) break;
        const lineOffset =
          pendingLength > 0 ? pendingOffset : streamOffset + lineStart;
        const currentLine = buffer.subarray(lineStart, lineEnd);
        const totalLineLength = pendingLength + currentLine.length;
        if (totalLineLength > maxLineBytes) {
          throw new SessionTranscriptPageTooLargeError(
            sessionId,
            totalLineLength,
            maxLineBytes,
          );
        }
        const rawLine =
          pendingLength > 0
            ? Buffer.concat([...pending, currentLine], totalLineLength)
            : currentLine;
        const line =
          rawLine.length > 0 && rawLine[rawLine.length - 1] === 0x0d
            ? rawLine.subarray(0, rawLine.length - 1)
            : rawLine;
        const keepGoing = await onLine(line, lineOffset, line.length);
        if (keepGoing === false) {
          stoppedEarly = true;
          stream.destroy();
          break;
        }
        await scheduler.afterUnit(line.length, signal);
        pending = [];
        pendingLength = 0;
        lineStart = lineEnd + 1;
      }
      if (stoppedEarly) break;

      if (lineStart < buffer.length) {
        if (pendingLength === 0) {
          pendingOffset = streamOffset + lineStart;
        }
        const tail = buffer.subarray(lineStart);
        const nextPendingLength = pendingLength + tail.length;
        if (nextPendingLength > maxLineBytes) {
          throw new SessionTranscriptPageTooLargeError(
            sessionId,
            nextPendingLength,
            maxLineBytes,
          );
        }
        pending.push(tail);
        pendingLength = nextPendingLength;
      }
      streamOffset += buffer.length;
    }

    signal?.throwIfAborted();
    if (!stoppedEarly && pendingLength > 0) {
      const rawLine = makePendingLine();
      const line =
        rawLine[rawLine.length - 1] === 0x0d
          ? rawLine.subarray(0, rawLine.length - 1)
          : rawLine;
      const keepGoing = await onLine(line, pendingOffset, line.length);
      if (keepGoing !== false) {
        await scheduler.afterUnit(line.length, signal);
      }
    }
  } catch (error) {
    if (signal?.aborted) {
      throw signal.reason;
    }
    throw error;
  } finally {
    if (signal) {
      signal.removeEventListener('abort', onAbort);
    }
    readStreamBytesHookForTest?.({
      filePath,
      startOffset,
      bytesRead: stream.bytesRead,
    });
    stream.destroy();
  }
}

async function readSegmentRecords(
  handle: fsp.FileHandle,
  filePath: string,
  segment: RecordSegment,
  uuid: string,
  lineCache: { value?: CachedPhysicalLine },
): Promise<ChatRecord[]> {
  if (segment.length === 0) return [];
  let records: ChatRecord[];
  if (
    lineCache.value?.offset === segment.offset &&
    lineCache.value.length === segment.length
  ) {
    records = lineCache.value.records;
  } else {
    await selectedLineReadHookForTest?.(segment.offset, segment.length);
    const buffer = Buffer.alloc(segment.length);
    await handle.read(buffer, 0, segment.length, segment.offset);
    const line = buffer.toString('utf8').trim();
    if (line.length === 0) return [];
    records = jsonl
      .parseLineTolerant<unknown>(line, filePath)
      .flatMap((value): ChatRecord[] => {
        const record = validateTranscriptRecord(value).record;
        return record ? [record as unknown as ChatRecord] : [];
      });
    lineCache.value = {
      offset: segment.offset,
      length: segment.length,
      records,
    };
  }
  const anomalySessionId = path.basename(filePath, '.jsonl');
  const record = records[segment.fragmentIndex];
  if (!record) {
    debugLogger.warn(
      `segment read anomaly: no fragment session=${anomalySessionId} ` +
        `uuid=${uuid} offset=${segment.offset} fragment=${segment.fragmentIndex}`,
    );
    // The frozen snapshot changed under us (e.g. an in-place rewrite that kept
    // the inode and byte length): the recorded offset no longer parses to the
    // expected record. Surface it as snapshot-unavailable (→ 409) rather than
    // silently dropping the record and returning a short/empty transcript.
    // 固定スナップショットが読み取り中に変わった（例: inode とバイト長を保ったままのその場書き換え）:
    // 記録されたオフセットを解析しても期待したレコードにならない。レコードを黙って落として短い/空の
    // トランスクリプトを返すのではなく、snapshot-unavailable（→ 409）として表に出す。
    throw new SessionTranscriptSnapshotUnavailableError(anomalySessionId);
  }
  if (record.uuid !== uuid) {
    debugLogger.warn(
      `segment read anomaly: uuid mismatch session=${anomalySessionId} ` +
        `expected=${uuid} actual=${record.uuid} offset=${segment.offset}`,
    );
    throw new SessionTranscriptSnapshotUnavailableError(anomalySessionId);
  }
  if (record.sessionId !== anomalySessionId) {
    debugLogger.warn(
      `segment read anomaly: session mismatch session=${anomalySessionId} ` +
        `recordSession=${record.sessionId} uuid=${uuid} offset=${segment.offset}`,
    );
    throw new SessionTranscriptSnapshotUnavailableError(anomalySessionId);
  }
  return [record];
}

async function forEachAggregatedRecord(
  index: TranscriptIndex,
  uuids: string[],
  onRecord: (record: ChatRecord) => void | Promise<void>,
  context?: AggregatedRecordReadContext,
): Promise<void> {
  if (!context) {
    await withAggregatedRecordReadContext(index, (readContext) =>
      forEachAggregatedRecord(index, uuids, onRecord, readContext),
    );
    return;
  }
  for (const uuid of uuids) {
    const entry = index.byUuid.get(uuid);
    if (!entry) continue;
    const preloadedRecord = context.preloadedRecords?.get(uuid);
    if (preloadedRecord) {
      context.preloadedRecords?.delete(uuid);
      await onRecord(preloadedRecord);
      continue;
    }
    const physicalRecords: ChatRecord[] = [];
    for (const segment of entry.segments) {
      physicalRecords.push(
        ...(await readSegmentRecords(
          context.handle,
          index.filePath,
          segment,
          uuid,
          context.lineCache,
        )),
      );
    }
    if (physicalRecords.length > 0) {
      await onRecord(aggregateTranscriptRecordFragments(physicalRecords));
    }
    await context.scheduler.afterUnit(
      entry.segments.reduce((total, segment) => total + segment.length, 0),
    );
  }
}

async function withAggregatedRecordReadContext<T>(
  index: TranscriptIndex,
  callback: (context: AggregatedRecordReadContext) => Promise<T>,
): Promise<T> {
  let handle: fsp.FileHandle;
  try {
    handle = await fsp.open(index.filePath, 'r');
  } catch (error) {
    if (isFileMissingError(error)) {
      throw new SessionTranscriptSnapshotUnavailableError(
        path.basename(index.filePath, '.jsonl'),
      );
    }
    throw error;
  }
  const context: AggregatedRecordReadContext = {
    handle,
    scheduler: new CooperativeReadScheduler(),
    lineCache: {},
    ...(index.projectedRecords
      ? { preloadedRecords: new Map(index.projectedRecords) }
      : {}),
  };
  try {
    return await callback(context);
  } finally {
    await context.handle.close();
  }
}

async function readAggregatedRecords(
  index: TranscriptIndex,
  uuids: string[],
): Promise<ChatRecord[]> {
  const records: ChatRecord[] = [];
  await forEachAggregatedRecord(index, uuids, (record) => {
    records.push(record);
  });
  return records;
}

async function readGoalStatePayloadBeforePosition(
  index: TranscriptIndex,
  position: number,
): Promise<GoalStateRecordPayloadV2 | undefined> {
  let low = 0;
  let high = index.goalStatePositions.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (index.goalStatePositions[middle]! < position) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  const goalStatePosition = index.goalStatePositions[low - 1];
  if (goalStatePosition === undefined) return undefined;
  const uuid = index.replayUuids[goalStatePosition]!;
  const [record] = await readAggregatedRecords(index, [uuid]);
  return parseGoalStateRecordPayloadV2(record?.systemPayload);
}

function lastUserPromptFromIndex(index: TranscriptIndex): string | undefined {
  for (let position = index.replayUuids.length - 1; position >= 0; position--) {
    const timestamp = index.byUuid.get(
      index.replayUuids[position]!,
    )?.lastUserPromptAt;
    if (timestamp !== undefined) return timestamp;
  }
  return undefined;
}

/**
 * The index entry for one record's first fragment.
 *
 * Shared so a projection-backed index answers navigation, goal and turn
 * questions exactly the way the physical scanner does; two copies of this field
 * list would drift and give a Managed session a different history than a legacy
 * one.
 *
 * 日本語
 * 1 レコードの最初のフラグメントに対応する索引エントリ。
 *
 * 共通化しているので、投影ベースの索引もナビゲーション・goal・ターンに関する問いに物理スキャナと
 * 全く同じように答えられる。このフィールド一覧を 2 箇所に持つと食い違いが生じ、Managed セッションが
 * Legacy セッションと異なる履歴を返すことになる。
 */
function newIndexEntry(
  record: ChatRecord,
  sessionId: string,
  segments: RecordSegment[],
): UuidIndexEntry {
  const navigationKind = navigationKindForRecord(record);
  return {
    parentUuid: record.parentUuid,
    lastUserPromptAt: userPromptTimestamp(record),
    sessionIdMatchesFile: record.sessionId === sessionId,
    type: record.type,
    ...(record.subtype !== undefined ? { subtype: record.subtype } : {}),
    inherited: record.forkedFrom !== undefined,
    sideTaskSource:
      record.type === 'system' &&
      record.subtype === 'session_source' &&
      isObjectRecord(record.systemPayload) &&
      record.systemPayload['sourceType'] === 'side_task',
    apiHistoryCompressionCandidate: isApiHistoryCompressionCandidate(record),
    resumeTokenCountsCandidate: isResumeTokenCountsCandidate(record),
    attributionSnapshotCandidate: isAttributionSnapshotCandidate(record),
    uiTelemetryCandidate: isRestoreUiTelemetryCandidate(record),
    goalRecoveryCandidate: isGoalRecoveryCandidate(record),
    turnHint: getSessionTurnRecordHint(record, sessionId),
    ...(navigationKind ? { navigationKind } : {}),
    ...(typeof record.daemonPromptId === 'string'
      ? { daemonPromptId: record.daemonPromptId }
      : {}),
    navigationTextSuppressed:
      record.subtype === 'cron' ||
      projectUserTranscriptForDisplay(record).displayText !== undefined,
    assistantPreviewCandidate: isAssistantPreviewCandidate(record),
    ...(record.subtype === 'turn_result' &&
    isTurnResultRecordPayload(record.systemPayload)
      ? { turnResultPromptId: record.systemPayload.promptId }
      : {}),
    segments,
  };
}

// 【補足】JSONL を snapshotSize バイトまで走査して TranscriptIndex を構築する中核処理。
// 各行を解析して uuid → バイト位置（セグメント）の対応、再生/ランタイム用の uuid 列、
// ナビゲーションターン、goal の位置、分岐点などを集める。base があれば前回の索引をコピーし、
// その続き（追記分）だけを走査する増分構築になる。同時実行数は transcriptBuildSemaphore で制限し、
// 見積もりバイト数やヒープ増加量が上限を超えたら SessionTranscriptTooLargeError で中断する。
// 呼び出し元は getCachedIndex() と、キャッシュを通さず新規構築する readRestoreProjection()。
async function buildIndex(params: {
  filePath: string;
  fileIdentity: SessionTranscriptFileIdentity;
  snapshotSize: number;
  lastUpdated: string;
  signal?: AbortSignal;
  base?: { index: TranscriptIndex; state: IncrementalIndexState };
}): Promise<TranscriptIndex> {
  const { filePath, fileIdentity, snapshotSize, lastUpdated, signal } = params;
  signal?.throwIfAborted();
  const sessionId = path.basename(filePath, '.jsonl');
  if (snapshotSize > SESSION_TRANSCRIPT_MAX_INDEX_BYTES) {
    debugLogger.warn(
      `index rejected: snapshot too large session=${sessionId} ` +
        `snapshotSize=${snapshotSize} max=${SESSION_TRANSCRIPT_MAX_INDEX_BYTES}`,
    );
    throw new SessionTranscriptTooLargeError(
      sessionId,
      snapshotSize,
      SESSION_TRANSCRIPT_MAX_INDEX_BYTES,
    );
  }

  let builtIndex: TranscriptIndex;
  let usedBase:
    | { index: TranscriptIndex; state: IncrementalIndexState }
    | undefined;
  let scanStartOffset = 0;

  const releaseBuild = await transcriptBuildSemaphore.acquire(signal);
  try {
    signal?.throwIfAborted();
    let prefixHash: crypto.Hash | undefined;
    if (
      params.base &&
      params.base.index.snapshotSize > 0 &&
      params.base.index.snapshotSize < snapshotSize
    ) {
      prefixHash = await verifyPrefixSha256(
        filePath,
        params.base.index.snapshotSize,
        params.base.state.prefixSha256,
        signal,
      );
      if (prefixHash) {
        usedBase = params.base;
        scanStartOffset = usedBase.index.snapshotSize;
      }
    }
    const snapshotHash = prefixHash ?? crypto.createHash('sha256');
    let lastByte = usedBase ? 0x0a : -1;

    const executionEngine = usedBase
      ? SessionExecutionEngineAccumulator.fromSnapshot(
          sessionId,
          usedBase.state.executionEngine,
        )
      : new SessionExecutionEngineAccumulator(sessionId);

    debugLogger.debug(
      `index build start session=${sessionId} snapshotSize=${snapshotSize}` +
        (usedBase ? ` incrementalFrom=${scanStartOffset}` : ''),
    );

    const byUuid = usedBase
      ? new Map(usedBase.index.byUuid)
      : new Map<string, UuidIndexEntry>();
    // Retain only the fields required by the shared branch resolver while the
    // frozen snapshot is parsed, so page reads never reopen the full active chain.
    // 固定スナップショットを解析する間、共有の分岐（branch）リゾルバーが必要とするフィールドだけを
    // 保持する。これによりページ読み取りで有効チェーン全体を開き直さずに済む。
    // 【補足】usedBase があれば（増分構築）、前回の索引の Map をコピーして続きから走査する。
    const branchPointRecords = usedBase
      ? new Map(usedBase.state.branchPointRecords)
      : new Map<string, BranchPointRecord>();
    let sequence = usedBase ? usedBase.index.physicalRecords.length : 0;
    let deltaRecords = 0;
    const physicalRecords: PhysicalRecordHint[] = usedBase
      ? usedBase.index.physicalRecords.slice()
      : [];
    let sourceReadComplete = usedBase
      ? usedBase.index.sourceReadComplete
      : true;
    let leafUuid: string | undefined = usedBase?.index.leafUuid;
    let firstRecordUuid: string | undefined = usedBase?.index.firstRecordUuid;
    let firstRecordTimestamp: string | undefined =
      usedBase?.state.firstRecordTimestamp;
    let startTime: string | undefined = usedBase?.state.rawStartTime;

    const maxIndexEstimateBytes = getMaxIndexEstimateBytes();
    const buildHeapUsedStart = process.memoryUsage().heapUsed;
    const heapSizeLimit = getHeapStatistics().heap_size_limit;
    const availableHeapBytes = Math.max(0, heapSizeLimit - buildHeapUsedStart);
    const remainingHeapBudget =
      availableHeapBudgetForTest ??
      Math.max(64 * 1024, Math.floor(availableHeapBytes / 2));
    // V8's heap_size_limit exceeds --max-old-space-size by a platform-dependent
    // margin (~96 MiB on x86_64 Node 26; larger on aarch64/Node 24, where a
    // 192 MiB old space can report roughly 2x that in heap_size_limit). Deducting
    // 96 MiB keeps 256+ MiB heaps below Mark-Compact OOM while giving ~512+ MiB
    // heaps 5/8 headroom above GC noise; smaller heaps on such platforms remain
    // subject to V8's pre-existing OOM limitation, matching base.
    // V8 の heap_size_limit は --max-old-space-size をプラットフォーム依存の幅だけ上回る
    // （x86_64 の Node 26 で約 96 MiB。aarch64/Node 24 ではもっと大きく、192 MiB の old space が
    // heap_size_limit ではその約 2 倍と報告されることがある）。96 MiB を差し引くことで、256 MiB 以上の
    // ヒープを Mark-Compact による OOM より下に保ちつつ、約 512 MiB 以上のヒープには GC のノイズを
    // 上回る 5/8 の余裕を与える。そうしたプラットフォームでのより小さなヒープは、base と同様に
    // V8 の既存の OOM 制約の影響を受けたままとなる。
    const estimatedOldSpaceAvailableBytes = Math.max(
      0,
      availableHeapBytes - 96 * 1024 * 1024,
    );
    const maxHeapGrowthBytes =
      availableHeapBudgetForTest ??
      Math.max(
        64 * 1024,
        Math.min(
          Math.floor((availableHeapBytes * 5) / 8),
          Math.floor((estimatedOldSpaceAvailableBytes * 3) / 4),
        ),
      );
    const maxIndexBuildBytes = Math.min(
      maxIndexEstimateBytes,
      remainingHeapBudget,
    );
    // Only mark a heap-limited estimate rejection retryable when live heap
    // occupancy is elevated (or a test injects a constrained headroom). An idle
    // process with a small fixed --max-old-space-size will reject the same file
    // on every retry.
    // ヒープ上限による見積もり拒否を「再試行可能（retryable）」とするのは、生きているヒープの
    // 使用量が高い場合（またはテストが余裕を絞って注入した場合）だけ。--max-old-space-size を小さく
    // 固定したアイドル状態のプロセスでは、何度再試行しても同じファイルが拒否されるため。
    const transientHeapPressure =
      availableHeapBudgetForTest !== undefined
        ? remainingHeapBudget < maxIndexEstimateBytes
        : remainingHeapBudget < maxIndexEstimateBytes &&
          buildHeapUsedStart >= Math.floor(heapSizeLimit / 4);
    let estimatedIndexBytes = usedBase
      ? usedBase.state.loopEstimatedBytes
      : INDEX_ENTRY_BASE_BYTES +
        INDEX_CONTAINER_BASE_BYTES * 7 +
        estimateStringBytes(filePath);

    try {
      await forEachLineInSnapshot(
        filePath,
        snapshotSize,
        sessionId,
        (line, offset, length) => {
          const text = line.toString('utf8').trim();
          if (text.length === 0) return;
          let fragmentIndex = 0;
          for (const { record } of executionEngine.parseLine(text, filePath)) {
            if (!record) {
              sourceReadComplete = false;
              continue;
            }
            if (firstRecordUuid === undefined) {
              firstRecordUuid = record.uuid;
              firstRecordTimestamp = record.timestamp;
            }
            if (isTranscriptConversationRecord(record)) {
              appendBranchPointRecord(
                branchPointRecords,
                record as unknown as ChatRecord,
              );
              if (record.timestamp) startTime ??= record.timestamp;
              leafUuid = record.uuid;
            }
            const existing = byUuid.get(record.uuid);
            const physicalHint: PhysicalRecordHint = {
              uuid: record.uuid,
              parentUuid: record.parentUuid,
              type: record.type,
              ...(record.subtype !== undefined
                ? { subtype: record.subtype }
                : {}),
            };
            physicalRecords.push(physicalHint);
            estimatedIndexBytes +=
              INDEX_CONTAINER_SLOT_BYTES +
              estimatePhysicalRecordHintBytes(physicalHint);
            const segment = {
              offset,
              length,
              sequence: sequence++,
              fragmentIndex,
            };
            fragmentIndex++;
            if (existing) {
              const target: UuidIndexEntry = usedBase
                ? {
                    ...existing,
                    segments: [...existing.segments, segment],
                    turnHint: { ...existing.turnHint },
                  }
                : existing;
              if (usedBase) {
                byUuid.set(record.uuid, target);
              } else {
                target.segments.push(segment);
              }
              const fragmentRecord = {
                ...(record as unknown as ChatRecord),
                type: target.type,
                subtype: target.subtype,
                systemPayload: target.navigationTextSuppressed
                  ? { displayText: '', hookContext: '' }
                  : undefined,
              } as ChatRecord;
              estimatedIndexBytes +=
                INDEX_CONTAINER_SLOT_BYTES + INDEX_SEGMENT_BYTES;
              target.sessionIdMatchesFile &&= record.sessionId === sessionId;
              target.navigationKind ??= navigationKindForRecord(fragmentRecord);
              target.assistantPreviewCandidate ||=
                isAssistantPreviewCandidate(fragmentRecord);
              target.uiTelemetryCandidate ||= isRestoreUiTelemetryCandidate({
                ...(record as unknown as ChatRecord),
                type: target.type,
                subtype: target.subtype,
              } as ChatRecord);
              if (target.type === 'assistant' && record.usageMetadata) {
                target.resumeTokenCountsCandidate =
                  isResumeTokenCountsCandidate({
                    ...(record as unknown as ChatRecord),
                    type: target.type,
                    subtype: target.subtype,
                  } as unknown as ChatRecord);
              }
              target.turnHint.countsAsUserPrompt ||= getSessionTurnRecordHint(
                record as unknown as ChatRecord,
                sessionId,
              ).countsAsUserPrompt;
            } else {
              const chatRecord = record as unknown as ChatRecord;
              const entry = newIndexEntry(chatRecord, sessionId, [segment]);
              byUuid.set(record.uuid, entry);
              estimatedIndexBytes += estimateUuidIndexEntryBytes(
                record.uuid,
                entry,
              );
            }
            if (estimatedIndexBytes > maxIndexBuildBytes) {
              const retryable =
                transientHeapPressure &&
                estimatedIndexBytes <= maxIndexEstimateBytes;
              throw new SessionTranscriptTooLargeError(
                sessionId,
                snapshotSize,
                maxIndexBuildBytes,
                {
                  dimension: 'index',
                  measuredBytes: estimatedIndexBytes,
                  ...(retryable ? { retryable: true } : {}),
                },
              );
            }
            // The cache estimate intentionally stays unchanged. For the hard
            // build ceiling, periodically sample real heap growth as well —
            // short-record retention can cost materially more than the estimate
            // on some runtimes, and estimation alone must not free a 1 GiB heap.
            // Always sample the first record so a depleted process cannot admit
            // a build even if there are fewer than 1024 records.
            // キャッシュ用の見積もりは意図的にそのまま変えない。構築のハード上限については、
            // 実際のヒープ増加量も定期的にサンプリングする — 短いレコードの保持は環境によって
            // 見積もりより大幅に多くメモリを使うことがあり、見積もりだけで 1 GiB のヒープを
            // 使い切らせてはならない。最初のレコードは必ずサンプリングし、レコード数が 1024 未満でも
            // メモリが枯渇したプロセスが構築を受け入れないようにする。
            // 【補足】(++deltaRecords & 1023) === 1 は 1 件目・1025 件目…と 1024 件ごとに真になる。
            if ((++deltaRecords & 1023) === 1) {
              const heapGrowth =
                process.memoryUsage().heapUsed - buildHeapUsedStart;
              if (heapGrowth > maxHeapGrowthBytes) {
                throw new SessionTranscriptTooLargeError(
                  sessionId,
                  snapshotSize,
                  maxHeapGrowthBytes,
                  {
                    dimension: 'index',
                    measuredBytes: heapGrowth,
                    retryable: true,
                  },
                );
              }
            }
          }
        },
        {
          startOffset: scanStartOffset,
          signal,
          onRawChunk: (chunk) => {
            if (chunk.length > 0) {
              snapshotHash.update(chunk);
              lastByte = chunk[chunk.length - 1]!;
            }
          },
        },
      );
    } catch (error) {
      if (isFileMissingError(error)) {
        throw new SessionTranscriptSnapshotUnavailableError(sessionId);
      }
      throw error;
    }
    sourceReadComplete &&= executionEngine.sourceComplete;

    for (const [uuid, entry] of byUuid) {
      if (!entry.sessionIdMatchesFile) {
        debugLogger.warn(
          `transcript session mismatch session=${sessionId} uuid=${uuid}`,
        );
        throw new SessionTranscriptSnapshotUnavailableError(sessionId);
      }
    }

    if (!leafUuid || !firstRecordUuid) {
      debugLogger.warn(
        `index build failed: no active transcript records session=${sessionId}`,
      );
      throw new EmptySessionTranscriptError(sessionId);
    }
    const rawStartTime = startTime;
    const resolvedStartTime = startTime ?? lastUpdated;
    const restoreStartTime = firstRecordTimestamp ?? resolvedStartTime;

    const chain = walkTranscriptUuidChain(leafUuid, (uuid) => {
      const entry = byUuid.get(uuid);
      return entry && isTranscriptConversationRecord(entry)
        ? {
            uuid,
            parentUuid: entry.parentUuid,
            sessionId,
            timestamp: resolvedStartTime,
            type: 'system',
          }
        : undefined;
    });
    const runtimeUuids = [...chain.uuids];
    const sourceBoundary = runtimeUuids.findIndex(
      (uuid) => byUuid.get(uuid)?.sideTaskSource === true,
    );
    const replayUuids =
      sourceBoundary >= 0
        ? runtimeUuids
            .slice(sourceBoundary)
            .filter((uuid) => byUuid.get(uuid)?.inherited !== true)
        : [...runtimeUuids];
    const goalStatePositions: number[] = [];
    const navigationTurns: TranscriptNavigationTurnHint[] = [];
    let currentPromptTurn: TranscriptNavigationTurnHint | undefined;
    let currentRealtimeTurn: TranscriptNavigationTurnHint | undefined;
    for (let position = 0; position < replayUuids.length; position++) {
      const uuid = replayUuids[position]!;
      const entry = byUuid.get(uuid);
      if (entry?.type === 'system' && entry.subtype === 'goal_state') {
        goalStatePositions.push(position);
      }
      if (entry?.navigationKind) {
        const turn: TranscriptNavigationTurnHint = {
          turnId: uuid,
          replayPosition: position,
          kind: entry.navigationKind,
          ...(entry.daemonPromptId ? { promptId: entry.daemonPromptId } : {}),
        };
        const ordinal = navigationTurns.length;
        if (entry.navigationOrdinal !== ordinal) {
          if (usedBase) {
            byUuid.set(uuid, { ...entry, navigationOrdinal: ordinal });
          } else {
            entry.navigationOrdinal = ordinal;
          }
        }
        navigationTurns.push(turn);
        if (entry.navigationKind === 'realtime') {
          currentRealtimeTurn = turn;
        } else {
          currentPromptTurn = turn;
          currentRealtimeTurn = undefined;
        }
        continue;
      }
      if (entry?.assistantPreviewCandidate) {
        const targetTurn =
          entry.subtype === 'realtime_message'
            ? currentRealtimeTurn
            : currentPromptTurn;
        if (targetTurn) targetTurn.finalAssistantRecordId = uuid;
      }
      if (entry?.turnResultPromptId && currentPromptTurn) {
        currentPromptTurn.promptId ??= entry.turnResultPromptId;
        currentPromptTurn = undefined;
      }
    }
    if (usedBase) {
      const activeTurnIds = new Set(navigationTurns.map((turn) => turn.turnId));
      for (const previousTurn of usedBase.index.navigationTurns) {
        if (activeTurnIds.has(previousTurn.turnId)) continue;
        const staleEntry = byUuid.get(previousTurn.turnId);
        if (staleEntry && staleEntry.navigationOrdinal !== undefined) {
          const cleared = { ...staleEntry };
          delete cleared.navigationOrdinal;
          byUuid.set(previousTurn.turnId, cleared);
        }
      }
    }
    const gaps: HistoryGap[] = [...chain.gaps];
    if (chain.cycleUuid) {
      debugLogger.debug(
        `active chain terminated: cycle session=${sessionId} uuid=${chain.cycleUuid}`,
      );
    }

    const branchPointsByAssistantUuid = new Map(
      [
        ...resolveBranchPoints(
          replayUuids.flatMap((uuid) => {
            const record = branchPointRecords.get(uuid);
            return record ? [record] : [];
          }),
        ).values(),
      ].map((point) => [point.assistantRecordUuid, point.checkpointUuid]),
    );

    debugLogger.debug(
      `index build complete session=${sessionId} mode=${usedBase ? 'incremental' : 'full'} ` +
        `startOffset=${scanStartOffset} records=${byUuid.size} ` +
        `runtime=${runtimeUuids.length} replay=${replayUuids.length} ` +
        `turns=${navigationTurns.length} gaps=${gaps.length} ` +
        `branchPoints=${branchPointsByAssistantUuid.size}`,
    );

    builtIndex = {
      executionEngine: executionEngine.finish({
        filePath,
        ...fileIdentity,
        size: snapshotSize,
        lastUpdated,
      }),
      filePath,
      fileIdentity,
      snapshotSize,
      leafUuid,
      firstRecordUuid,
      physicalRecords,
      sourceReadComplete,
      runtimeUuids,
      replayUuids,
      navigationTurns,
      goalStatePositions,
      gaps,
      restoreStartTime,
      startTime: resolvedStartTime,
      lastUpdated,
      byUuid,
      branchPointsByAssistantUuid,
    };
    const finalEstimatedBytes = estimateIndexCacheBytes(builtIndex);
    if (finalEstimatedBytes > maxIndexBuildBytes) {
      const retryable =
        transientHeapPressure && finalEstimatedBytes <= maxIndexEstimateBytes;
      throw new SessionTranscriptTooLargeError(
        sessionId,
        snapshotSize,
        maxIndexBuildBytes,
        {
          dimension: 'index',
          measuredBytes: finalEstimatedBytes,
          ...(retryable ? { retryable: true } : {}),
        },
      );
    }
    const finalHeapGrowth = process.memoryUsage().heapUsed - buildHeapUsedStart;
    if (finalHeapGrowth > maxHeapGrowthBytes) {
      throw new SessionTranscriptTooLargeError(
        sessionId,
        snapshotSize,
        maxHeapGrowthBytes,
        {
          dimension: 'index',
          measuredBytes: finalHeapGrowth,
          retryable: true,
        },
      );
    }

    pendingIncrementalIndexStates.set(builtIndex, {
      branchPointRecords,
      executionEngine: executionEngine.snapshot(),
      firstRecordTimestamp,
      rawStartTime,
      loopEstimatedBytes: estimatedIndexBytes,
      prefixSha256: snapshotHash.digest('hex'),
      endsWithNewline: lastByte === 0x0a,
    });
  } finally {
    releaseBuild();
  }

  indexBuildModeHookForTest?.({
    filePath,
    mode: usedBase ? 'incremental' : 'full',
    startOffset: scanStartOffset,
    snapshotSize,
  });
  await indexBuildCompleteHookForTest?.(filePath);

  return builtIndex;
}

// 【補足】索引取得の入口。キャッシュキー（パス・dev/ino・サイズ・mtime）で indexCache を引き、
//   - hit: 有効期限内の完成済み索引を LRU の末尾へ移して返す。
//   - pending: 同じキーで構築中のタスクがあれば attach() して結果を共有する。
//   - miss: findExtendableBaseIndex() で増分構築の土台を探し、createSharedAbortableTask() で
//     buildIndex() を実行。完了後にスナップショットを再検証し、予算が許せばキャッシュへ登録する。
// onCacheState はどの経路を通ったかを呼び出し元（計測用）に通知するコールバック。
async function getCachedIndex(params: {
  filePath: string;
  fileIdentity: SessionTranscriptFileIdentity;
  snapshotSize: number;
  lastUpdated: string;
  signal?: AbortSignal;
  onCacheState?: (state: 'hit' | 'pending' | 'miss') => void;
}): Promise<TranscriptIndex> {
  params.signal?.throwIfAborted();
  const now = Date.now();
  pruneCache(now);
  const key = makeCacheKey(
    params.filePath,
    params.fileIdentity,
    params.snapshotSize,
    params.lastUpdated,
  );
  const cached = indexCache.get(key);
  if (cached?.value && cached.expiresAt > now) {
    indexCache.delete(key);
    indexCache.set(key, cached);
    debugLogger.debug(`index cache hit ${key}`);
    params.onCacheState?.('hit');
    return cached.value;
  }
  if (cached?.pending && cached.expiresAt > now && !cached.task?.aborted()) {
    debugLogger.debug(`index cache pending hit ${key}`);
    params.onCacheState?.('pending');
    return cached.task ? cached.task.attach(params.signal) : cached.pending;
  }

  debugLogger.debug(`index cache miss ${key}`);
  params.onCacheState?.('miss');
  const base = findExtendableBaseIndex(
    params.filePath,
    params.fileIdentity,
    params.snapshotSize,
    now,
  );
  // Waiters share the verified completion, not the raw build: a snapshot
  // rewritten under the build must fail every sharer closed, not only the
  // initiator's cache admission.
  // 待機者が共有するのは生の構築処理ではなく「検証済みの完了」: 構築中にスナップショットが
  // 書き換えられたら、開始者のキャッシュ受け入れだけでなく共有者全員を安全側に失敗させる必要がある。
  const owner: { task?: SharedAbortableTask<TranscriptIndex> } = {};
  const clearIfOwned = () => {
    if (owner.task && indexCache.get(key)?.task === owner.task) {
      indexCache.delete(key);
    }
  };
  const task = createSharedAbortableTask(async (taskSignal) => {
    try {
      const value = await buildIndex({
        ...params,
        signal: taskSignal,
        base,
      });
      // A build can complete after the file was rewritten or replaced under it
      // (equal-size mtime move, identity change, truncation). Re-verify the
      // frozen snapshot before ANY early return or admission: cache-entry
      // ownership only governs cache writes and deletes, never whether the
      // built index is safe to serve, so every sharer of the build fails
      // closed together. allowAppend keeps a prefix frozen across a concurrent
      // append valid.
      // 構築は、その最中にファイルが書き換え・置き換えられた後で完了することがある（同サイズでの
      // mtime 変化、同一性の変化、切り詰め）。早期 return や受け入れの「どれよりも前に」固定
      // スナップショットを再検証する: キャッシュエントリの所有権が左右するのはキャッシュの書き込みと
      // 削除だけで、構築した索引を返して安全かどうかではない。だから構築を共有する全員が一緒に
      // 安全側に失敗する。allowAppend（第 5 引数 true）により、並行して追記されても固定した
      // プレフィックスは有効なまま扱われる。
      let verifiedSize: number | undefined;
      try {
        verifiedSize = await verifiedSnapshotSize(
          params.filePath,
          params.fileIdentity,
          params.snapshotSize,
          params.lastUpdated,
          true,
        );
      } catch (error) {
        // A transient stat error (EMFILE/EIO/EACCES) leaves the file state
        // unknown: serve the built snapshot uncached rather than fail a page
        // that was ready. ENOENT maps to undefined inside verifiedSnapshotSize.
        // 一時的な stat エラー（EMFILE/EIO/EACCES）ではファイル状態が不明になる: 準備できたページを
        // 失敗させるのではなく、構築したスナップショットをキャッシュせずに返す。ENOENT は
        // verifiedSnapshotSize 内部で undefined に対応付けられる。
        clearIfOwned();
        debugLogger.debug(
          `index cache skipped verify after stat error ${key}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        return value;
      }
      if (verifiedSize === undefined) {
        clearIfOwned();
        debugLogger.debug(`index cache skipped changed snapshot ${key}`);
        throw new SessionTranscriptSnapshotUnavailableError(
          path.basename(params.filePath, '.jsonl'),
        );
      }
      // The signature check yielded; the pending entry may have been replaced
      // (TTL expiry or the 32-entry LRU). The verified value is still safe to
      // serve, but this completion no longer owns the cache slot. Everything
      // from here to the cache write is synchronous: the ownership check, the
      // class budget math and the reclaim all see one consistent cache state,
      // and the reclaim uses the length the signature was verified against
      // instead of a second stat that could fail or observe a newer file.
      // シグネチャ検証の await で処理が譲られたので、保留中のエントリが置き換えられている可能性が
      // ある（TTL 切れや 32 件の LRU による）。検証済みの値は返しても安全だが、この完了処理はもう
      // キャッシュ枠の所有者ではない。ここからキャッシュ書き込みまではすべて同期処理: 所有権チェック、
      // クラス予算の計算、回収がすべて一貫したキャッシュ状態を見る。回収には、失敗したり新しい
      // ファイルを見たりし得る 2 回目の stat ではなく、シグネチャ検証に使った長さを使う。
      if (indexCache.get(key)?.task !== owner.task) {
        debugLogger.debug(`index cache skipped stale completion ${key}`);
        return value;
      }
      const { byteSize, oversized, classBudget, incrementalState } =
        resolveAdmissionSizeAndIncrementalState(value);
      pendingIncrementalIndexStates.delete(value);
      if (byteSize > classBudget) {
        clearIfOwned();
        debugLogger.debug(
          `index cache skipped oversized entry ${key} byteSize=${byteSize}`,
        );
        return value;
      }
      const classBytes = getIndexCacheBytesByClass();
      if (
        (oversized ? classBytes.oversized : classBytes.shared) + byteSize >
        classBudget
      ) {
        // Evict superseded prefixes only when the new snapshot fits after the
        // reclaim; otherwise the eviction would force their still-readable
        // frozen cursors to rebuild for an admission that is refused anyway.
        // The verified current file length decides whether a longer cached
        // prefix is unreachable (a same-millisecond truncation keeps the
        // mtime).
        // 置き換え済みの古いプレフィックスを追い出すのは、回収後に新しいスナップショットが収まる
        // 場合だけ。そうでないと、どうせ拒否される受け入れのために、まだ読める固定カーソルに
        // 再構築を強いることになる。より長いキャッシュ済みプレフィックスが到達不能かどうかは、
        // 検証済みの現在のファイル長で判断する（同一ミリ秒内の切り詰めは mtime を変えないため）。
        const reclaimable = supersededSnapshotBytes(
          params.filePath,
          params.snapshotSize,
          params.lastUpdated,
          params.fileIdentity,
          { size: verifiedSize, verified: true },
          oversized,
        );
        if (
          (oversized ? classBytes.oversized : classBytes.shared) -
            reclaimable +
            byteSize >
          classBudget
        ) {
          indexCache.delete(key);
          debugLogger.debug(
            `index cache skipped byte-budget admission ${key} byteSize=${byteSize}`,
          );
          return value;
        }
        evictSupersededSnapshots(
          params.filePath,
          params.snapshotSize,
          params.lastUpdated,
          params.fileIdentity,
          { size: verifiedSize, verified: true },
          oversized,
        );
      }
      // Map.set updates an existing key in place; the placeholder has held
      // its insertion position through the build while the count-cap prune
      // skipped it. Delete first so the completion lands at the MRU tail
      // instead of being the prune's first eviction candidate.
      // Map.set は既存キーをその場で更新する（挿入順は変わらない）。プレースホルダーは構築中も
      // 挿入位置を保持しており、件数上限による prune はそれをスキップしていた。先に delete することで、
      // 完了したエントリが prune の最初の追い出し候補になるのではなく、MRU（最近使用）側の末尾に入る。
      // 【補足】JS の Map は挿入順を保持するので、Java の LinkedHashMap のように LRU に使える。
      indexCache.delete(key);
      const cacheEntry: CacheEntry = {
        value,
        byteSize,
        expiresAt: Date.now() + INDEX_CACHE_TTL_MS,
      };
      indexCache.set(key, cacheEntry);
      if (incrementalState) {
        incrementalIndexStates.set(value, incrementalState);
      }
      pruneCache();
      return value;
    } catch (error) {
      clearIfOwned();
      debugLogger.debug(
        `index cache completion rejected ${key}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      throw error;
    }
  }, clearIfOwned);
  owner.task = task;
  indexCache.set(key, {
    pending: task.promise,
    task,
    expiresAt: now + INDEX_CACHE_TTL_MS,
  });
  return task.attach(params.signal);
}

function makeReplayIndex(
  index: TranscriptIndex,
  hideInheritedHistory: boolean,
): TranscriptIndex {
  const replayUuids = hideInheritedHistory
    ? index.replayUuids.filter(
        (uuid) => index.byUuid.get(uuid)?.inherited !== true,
      )
    : index.replayUuids;
  if (replayUuids === index.replayUuids) return index;
  const goalStatePositions: number[] = [];
  for (let position = 0; position < replayUuids.length; position++) {
    const entry = index.byUuid.get(replayUuids[position]!);
    if (entry?.type === 'system' && entry.subtype === 'goal_state') {
      goalStatePositions.push(position);
    }
  }
  return { ...index, replayUuids, goalStatePositions };
}

function selectRestoreReplayUuids(
  index: TranscriptIndex,
  sessionId: string,
  replay: SessionRestoreReplaySelection,
):
  | {
      index: TranscriptIndex;
      uuids: string[];
      hasMore: boolean;
      nextPosition: number;
    }
  | undefined {
  if (replay.kind === 'none') return undefined;
  const replayIndex = makeReplayIndex(index, replay.hideInheritedHistory);
  if (replay.kind === 'all') {
    const maxAllReplayBytes = getMaxAllReplayBytes();
    let totalReplayBytes = 0;
    for (const uuid of replayIndex.replayUuids) {
      const entry = replayIndex.byUuid.get(uuid);
      if (!entry) continue;
      for (const segment of entry.segments) {
        totalReplayBytes += segment.length;
      }
      if (totalReplayBytes > maxAllReplayBytes) {
        throw new SessionTranscriptTooLargeError(
          sessionId,
          index.snapshotSize,
          maxAllReplayBytes,
          { dimension: 'replay', measuredBytes: totalReplayBytes },
        );
      }
    }
    return {
      index: replayIndex,
      uuids: replayIndex.replayUuids,
      hasMore: false,
      nextPosition: 0,
    };
  }
  const limit = normalizeLimit(replay.limit);
  const selected = selectBackwardPageUuids(
    replayIndex,
    sessionId,
    replayIndex.replayUuids.length,
    limit,
    SESSION_TRANSCRIPT_MAX_PAGE_BYTES,
  );
  return {
    index: replayIndex,
    uuids: selected.uuids,
    hasMore: selected.nextPosition > 0,
    nextPosition: selected.nextPosition,
  };
}

function validateRestoreReplaySelection(
  replay: SessionRestoreReplaySelection,
): void {
  if (replay.kind === 'recent') normalizeLimit(replay.limit);
}

async function assertIndexSnapshotUnchanged(
  index: TranscriptIndex,
  sessionId: string,
): Promise<void> {
  if (
    !(await hasSnapshotSignature(
      index.filePath,
      index.fileIdentity,
      index.snapshotSize,
      index.lastUpdated,
    ))
  ) {
    throw new SessionTranscriptSnapshotUnavailableError(sessionId);
  }
}

// The verified current file length, or undefined when the file no longer
// matches the snapshot signature. ENOENT maps to undefined; a transient
// stat error throws so the caller can choose its degradation. Admission
// reuses the returned length instead of stat-ing again, keeping the
// ownership check, budget math and cache writes synchronous with the
// verification — no second syscall can fail uncaught or observe a file
// state newer than the one the signature was verified against.
// 検証済みの現在のファイル長を返す。ファイルがスナップショットのシグネチャと一致しなくなっていれば
// undefined。ENOENT は undefined に対応させ、一時的な stat エラーは throw して呼び出し元に
// 劣化動作の選び方を任せる。キャッシュ受け入れ処理は再度 stat せずにこの戻り値の長さを再利用し、
// 所有権チェック・予算計算・キャッシュ書き込みを検証と同期的に（間に await を挟まず）行う —
// 2 回目のシステムコールが捕捉されずに失敗したり、シグネチャ検証時より新しいファイル状態を
// 見たりすることがない。
async function verifiedSnapshotSize(
  filePath: string,
  fileIdentity: SessionTranscriptFileIdentity,
  snapshotSize: number,
  lastUpdated: string,
  allowAppend = false,
): Promise<number | undefined> {
  let stats: fs.Stats;
  try {
    stats = await fsp.stat(filePath);
  } catch (error) {
    if (isFileMissingError(error)) return undefined;
    throw error;
  }
  const matches =
    (stats.size === snapshotSize ||
      (allowAppend && stats.size > snapshotSize)) &&
    sameFileIdentity(fileIdentityFromStats(stats), fileIdentity) &&
    ((allowAppend && stats.size > snapshotSize) ||
      new Date(stats.mtimeMs).toISOString() === lastUpdated);
  return matches ? stats.size : undefined;
}

async function hasSnapshotSignature(
  filePath: string,
  fileIdentity: SessionTranscriptFileIdentity,
  snapshotSize: number,
  lastUpdated: string,
  allowAppend = false,
): Promise<boolean> {
  return (
    (await verifiedSnapshotSize(
      filePath,
      fileIdentity,
      snapshotSize,
      lastUpdated,
      allowAppend,
    )) !== undefined
  );
}

// 【補足】索引もキャッシュも使わず、JSONL ファイルを stat 時点のサイズまで 1 回通読して
// レコード配列・最初のレコード・実行エンジン状態を返す。ファイルが無ければ undefined。
// 読み終えた後に hasSnapshotSignature() でファイルが読み取り中に変わっていないことを確認し、
// 変わっていれば SessionTranscriptSnapshotUnavailableError を投げる。
// packages/cli/src/serve/session-execution-engine-selector.ts から呼ばれる。
export async function readSessionTranscriptSnapshot(
  filePath: string,
  sessionId: string,
  collectRecords = true,
): Promise<
  | {
      records: ChatRecord[];
      firstRecord?: ChatRecord;
      executionEngine: SessionExecutionEngineState;
      stats: fs.Stats;
      /** False when any line did not parse whole. （いずれかの行が完全に解析できなかった場合は false） */
      sourceReadComplete: boolean;
    }
  | undefined
> {
  let stats: fs.Stats;
  try {
    stats = await fsp.stat(filePath);
  } catch (error) {
    if (isFileMissingError(error)) return undefined;
    throw error;
  }
  if (!stats.isFile()) {
    throw new SessionTranscriptSnapshotUnavailableError(sessionId);
  }
  const fileIdentity = fileIdentityFromStats(stats);
  const lastUpdated = new Date(stats.mtimeMs).toISOString();
  const owner = new SessionExecutionEngineAccumulator(sessionId);
  const records: ChatRecord[] = [];
  let firstRecord: ChatRecord | undefined;
  await forEachLineInSnapshot(filePath, stats.size, sessionId, (line) => {
    for (const { value } of owner.parseLine(
      line.toString('utf8').trim(),
      filePath,
    )) {
      firstRecord ??= value as ChatRecord;
      if (collectRecords) records.push(value as ChatRecord);
    }
  });
  if (
    !(await hasSnapshotSignature(
      filePath,
      fileIdentity,
      stats.size,
      lastUpdated,
    ))
  ) {
    throw new SessionTranscriptSnapshotUnavailableError(sessionId);
  }
  return {
    records,
    firstRecord,
    stats,
    sourceReadComplete: owner.sourceComplete,
    executionEngine: owner.finish({
      filePath,
      ...fileIdentity,
      size: stats.size,
      lastUpdated,
    }),
  };
}

function offerFreshIndexToCache(index: TranscriptIndex): void {
  // Projected indexes are only built for a page request and their byte
  // estimate ignores `projectedRecords`. Caching one would both inflate the
  // cache's byte budget and serve wrapper-free pages from the physical-index
  // cache.
  // 投影された索引はページ要求のためだけに作られ、そのバイト見積もりは `projectedRecords` を
  // 無視している。それをキャッシュすると、キャッシュのバイト予算を膨らませるうえ、物理索引の
  // キャッシュからラッパーを含まないページを返してしまう。
  // 【補足】この関数は、読み取りの過程で作った新しい索引を（入る余地があれば）キャッシュへ登録する。
  if (index.projectedRecords !== undefined) return;
  pruneCache();
  const key = makeCacheKey(
    index.filePath,
    index.fileIdentity,
    index.snapshotSize,
    index.lastUpdated,
  );
  if (indexCache.has(key)) return;
  const { byteSize, oversized, classBudget, incrementalState } =
    resolveAdmissionSizeAndIncrementalState(index);
  pendingIncrementalIndexStates.delete(index);
  if (byteSize > classBudget) {
    debugLogger.debug(
      `fresh index cache offer skipped ${key} byteSize=${byteSize}`,
    );
    return;
  }
  const classBytes = getIndexCacheBytesByClass();
  const countFull = indexCache.size >= INDEX_CACHE_MAX_ENTRIES;
  if (
    (oversized ? classBytes.oversized : classBytes.shared) + byteSize >
      classBudget ||
    countFull
  ) {
    // Same fit-before-evict judgment as getCachedIndex, extended to the
    // 32-entry count cap: a refused offer must not evict the superseded
    // prefix it cannot replace. The byte arm stays class-scoped, but count
    // slots are class-agnostic — a superseded same-file entry in the other
    // class frees a slot too.
    // Every offer caller verifies the snapshot unchanged immediately
    // before offering, so the snapshot length is the current file length.
    // getCachedIndex と同じ「追い出す前に収まるか判定する」判断を、32 件のエントリ数上限にも
    // 拡張したもの: 拒否された提供（offer）が、置き換えられもしない古いプレフィックスを追い出しては
    // ならない。バイト側はクラス単位のままだが、件数の枠はクラスに依存しない — 別クラスにある
    // 同一ファイルの置き換え済みエントリも枠を空ける。
    // offer の呼び出し元はいずれも提供直前にスナップショットが変わっていないことを検証するので、
    // スナップショット長が現在のファイル長になる。
    const current: ReclaimContext = {
      size: index.snapshotSize,
      verified: true,
    };
    const reclaimable = supersededSnapshotBytes(
      index.filePath,
      index.snapshotSize,
      index.lastUpdated,
      index.fileIdentity,
      current,
      oversized,
    );
    const reclaimableOtherClass = countFull
      ? supersededSnapshotBytes(
          index.filePath,
          index.snapshotSize,
          index.lastUpdated,
          index.fileIdentity,
          current,
          !oversized,
        )
      : 0;
    if (
      (oversized ? classBytes.oversized : classBytes.shared) -
        reclaimable +
        byteSize >
        classBudget ||
      (countFull && reclaimable + reclaimableOtherClass === 0)
    ) {
      debugLogger.debug(
        `fresh index cache offer skipped ${key} byteSize=${byteSize}`,
      );
      return;
    }
    evictSupersededSnapshots(
      index.filePath,
      index.snapshotSize,
      index.lastUpdated,
      index.fileIdentity,
      current,
      oversized,
    );
    if (countFull && reclaimable === 0) {
      evictSupersededSnapshots(
        index.filePath,
        index.snapshotSize,
        index.lastUpdated,
        index.fileIdentity,
        current,
        !oversized,
      );
    }
  }
  const entry: CacheEntry = {
    value: index,
    byteSize,
    expiresAt: Date.now() + INDEX_CACHE_TTL_MS,
  };
  indexCache.set(key, entry);
  if (incrementalState) {
    incrementalIndexStates.set(index, incrementalState);
  }
  accountManagedProjection(index, entry, {
    size: index.snapshotSize,
    verified: true,
  });
}

// A fresh read of the live file length for frozen-prefix growth reclaim.
// The frozen snapshot is NOT re-verified here — the page already passed
// its snapshot guards, and a truncation or replacement under the read is
// exactly what the reclaim must see. Any stat failure leaves the context
// undefined: reclaim is skipped rather than reclaiming blind.
// 固定プレフィックスの伸長に伴う回収（reclaim）のために、現在のファイル長を新たに読み取る。
// ここでは固定スナップショットを再検証しない — ページは既にスナップショットのガードを通過しており、
// 読み取り中の切り詰めや置き換えこそが回収処理が見なければならないものだから。stat が何らかの理由で
// 失敗したらコンテキストは undefined のまま: 状況が分からないまま回収するのではなく回収を省略する。
async function frozenReclaimContext(
  filePath: string,
): Promise<ReclaimContext | undefined> {
  try {
    const stats = await fsp.stat(filePath);
    return { size: stats.size, verified: false };
  } catch {
    return undefined;
  }
}

function lastUuidMatching(
  index: TranscriptIndex,
  predicate: (entry: UuidIndexEntry) => boolean,
): string | undefined {
  for (
    let position = index.runtimeUuids.length - 1;
    position >= 0;
    position--
  ) {
    const uuid = index.runtimeUuids[position]!;
    const entry = index.byUuid.get(uuid);
    if (entry && predicate(entry)) return uuid;
  }
  return undefined;
}

function selectArtifactUuids(index: TranscriptIndex): string[] {
  return selectActiveSideArtifactRecordUuids(
    index.physicalRecords,
    index.runtimeUuids,
  );
}

// Null prototype: record uuids are untrusted, and '__proto__' would silently
// drop the entry on a plain object.
// プロトタイプなし（Object.create(null)）のオブジェクトを使う: レコードの uuid は信頼できない
// 入力であり、通常のオブジェクトだと '__proto__' というキーのエントリが黙って失われるため。
function branchPointsForRecords(
  index: TranscriptIndex,
  records: readonly ChatRecord[],
): Record<string, string> | undefined {
  let branchPoints: Record<string, string> | undefined;
  for (const record of records) {
    const checkpointUuid = index.branchPointsByAssistantUuid.get(record.uuid);
    if (checkpointUuid !== undefined) {
      (branchPoints ??= Object.create(null))[record.uuid] = checkpointUuid;
    }
  }
  return branchPoints;
}

function indexHasManagedHeader(index: TranscriptIndex): boolean {
  return index.physicalRecords.some(
    (record) => record.subtype === MANAGED_SESSION_HEADER_SUBTYPE,
  );
}

function assertManagedProjectedBodyBudget(
  records: readonly ChatRecord[],
  sessionId: string,
  snapshotSize: number,
  maxBodyBytes: number | undefined,
): void {
  if (maxBodyBytes === undefined) return;
  let total = 0;
  for (const record of records) {
    total += Buffer.byteLength(JSON.stringify(record), 'utf8');
    if (total > maxBodyBytes) {
      throw new SessionTranscriptTooLargeError(
        sessionId,
        snapshotSize,
        maxBodyBytes,
        { dimension: 'replay', measuredBytes: total },
      );
    }
  }
}

function assertManagedAllReplayBudget(
  records: readonly ChatRecord[],
  sessionId: string,
  snapshotSize: number,
  replay: SessionRestoreReplaySelection,
): void {
  if (replay.kind !== 'all') return;
  assertManagedProjectedBodyBudget(
    records,
    sessionId,
    snapshotSize,
    getMaxAllReplayBytes(),
  );
}

/**
 * Builds a replay page over projected records.
 *
 * There is nothing to select by uuid here: the projection is already the
 * committed history in order, so the selection is a suffix of it. Inherited
 * history has nothing to hide either -- forking a Managed session is refused, so
 * no record in the log belongs to another session.
 *
 * 日本語
 * 投影されたレコードに対する再生（replay）ページを組み立てる。
 *
 * ここでは uuid で選ぶものは何もない: 投影は既にコミット済み履歴を順に並べたものなので、
 * 選択はその末尾部分（suffix）になる。継承された履歴を隠す必要もない -- Managed セッションの
 * フォークは拒否されるので、ログ内のどのレコードも別セッションのものではない。
 * 【補足】selection.kind が 'none' なら undefined、'recent' なら末尾 limit 件、それ以外は全件。
 */
function managedReplayPage(
  records: ChatRecord[],
  selection: SessionRestoreReplaySelection,
): SessionRestoreReplayPage | undefined {
  if (selection.kind === 'none') return undefined;
  const selected =
    selection.kind === 'recent' ? records.slice(-selection.limit) : records;
  const hasMore = selected.length < records.length;
  return {
    records: selected,
    gaps: [],
    hasMore,
    ...(hasMore && selected[0] ? { anchorRecordId: selected[0].uuid } : {}),
  };
}

/**
 * Derives navigation turns from projected records.
 *
 * The physical log of a Managed session holds only wrapper records, which carry
 * no navigation kind, so deriving turns from the index would report a session
 * with history as having no turns at all. The rules mirror the index builder's:
 * the projection is the replay, so a record's position in it is its replay
 * position.
 *
 * 日本語
 * 投影されたレコードからナビゲーション用のターンを導出する。
 *
 * Managed セッションの物理ログはラッパーレコードしか持たず、それらはナビゲーション種別を持たないので、
 * 索引からターンを導出すると、履歴のあるセッションをターンが 1 つもないと報告してしまう。
 * 規則は索引ビルダーのものを踏襲する: 投影がそのまま再生（replay）なので、投影内のレコード位置が
 * 再生位置になる。
 */
function managedNavigationTurns(
  records: readonly ChatRecord[],
): TranscriptNavigationTurnHint[] {
  const turns: TranscriptNavigationTurnHint[] = [];
  let currentPromptTurn: TranscriptNavigationTurnHint | undefined;
  let currentRealtimeTurn: TranscriptNavigationTurnHint | undefined;
  for (const [position, record] of records.entries()) {
    const navigationKind = navigationKindForRecord(record);
    if (navigationKind) {
      const turn: TranscriptNavigationTurnHint = {
        turnId: record.uuid,
        replayPosition: position,
        kind: navigationKind,
        ...(typeof record.daemonPromptId === 'string' && record.daemonPromptId
          ? { promptId: record.daemonPromptId }
          : {}),
      };
      turns.push(turn);
      if (navigationKind === 'realtime') {
        currentRealtimeTurn = turn;
      } else {
        currentPromptTurn = turn;
        currentRealtimeTurn = undefined;
      }
      continue;
    }
    if (isAssistantPreviewCandidate(record)) {
      const targetTurn =
        record.subtype === 'realtime_message'
          ? currentRealtimeTurn
          : currentPromptTurn;
      if (targetTurn) targetTurn.finalAssistantRecordId = record.uuid;
    }
    if (
      record.subtype === 'turn_result' &&
      isTurnResultRecordPayload(record.systemPayload) &&
      currentPromptTurn
    ) {
      currentPromptTurn.promptId ??= record.systemPayload.promptId;
      currentPromptTurn = undefined;
    }
  }
  return turns;
}

/**
 * Projections of the snapshots the index cache still holds.
 *
 * Weakly keyed so it inherits that cache's invalidation exactly: a new file
 * identity or snapshot size builds a new index, which misses here.
 *
 * 日本語
 * 索引キャッシュがまだ保持しているスナップショットの投影。
 *
 * 弱参照キー（WeakMap）なので、キャッシュの無効化をそのまま引き継ぐ: ファイル同一性や
 * スナップショットサイズが変わると新しい索引が作られ、ここではヒットしなくなる。
 */
const managedProjections = new WeakMap<
  TranscriptIndex,
  {
    readonly records: ChatRecord[];
    readonly titleInfo: { title?: string; source?: 'auto' | 'manual' };
  }
>();
// Session title metadata is a few bytes and is never what the class byte
// budget is sizing; keep it in a separate WeakMap so refusing to retain the
// decoded bodies does not drop customTitle/titleSource from the restore
// payload (while still deleting the bodies from managedProjections so a
// follow-up read re-decodes instead of seeing an empty record list).
// セッションタイトルのメタデータは数バイトで、予算クラスのバイト数が想定している対象ではない。
// 別の WeakMap に分けておくことで、デコード済み本体の保持を拒否しても復元ペイロードから
// customTitle/titleSource が落ちないようにする（本体は managedProjections から削除するので、
// 後続の読み取りは空のレコード一覧を見るのではなく再デコードする）。
const managedProjectionTitles = new WeakMap<
  TranscriptIndex,
  { title?: string; source?: 'auto' | 'manual' }
>();

function estimateManagedProjectionBytes(projection: {
  readonly records: ChatRecord[];
  readonly titleInfo: { title?: string; source?: 'auto' | 'manual' };
}): number {
  // Fold per record rather than stringifying the whole history at once: a
  // single giant JSON string would transiently allocate hundreds of MiB on
  // the event loop for a large managed session. Same UTF-16 caliber as the
  // index and hook estimates; the omitted array brackets/commas are
  // negligible against the bodies.
  // 履歴全体を一度に文字列化せず、レコードごとに積算する: 大きな managed セッションでは
  // 巨大な JSON 文字列 1 個がイベントループ上で一時的に数百 MiB を確保してしまうため。
  // 索引やフックの見積もりと同じ UTF-16 基準。省略した配列の括弧やカンマは本体に比べて無視できる。
  let bytes =
    INDEX_CONTAINER_BASE_BYTES +
    estimateStringBytes(JSON.stringify(projection.titleInfo));
  for (const record of projection.records) {
    bytes += estimateStringBytes(JSON.stringify(record));
  }
  return bytes;
}

// A restore projection can be decoded while its index is not yet cached and
// then offered to the cache; account the retained bodies at admission, or
// drop them when they do not fit the entry's budget class.
// current follows cacheAdditionFitsClassBudget: the offer door passes the
// just-verified snapshot length, a frozen-prefix decode passes a fresh
// stat of the live file (or undefined when the stat failed) so retention
// never reclaims the live index.
//
// 日本語
// 復元用の投影は、索引がまだキャッシュされていない間にデコードされ、その後キャッシュに
// 提供（offer）されることがある。受け入れ時に保持される本体を計上するか、エントリの予算クラスに
// 収まらなければ破棄する。current は cacheAdditionFitsClassBudget に従う: offer 経路は検証した
// 直後のスナップショット長を渡し、固定プレフィックスのデコードは現在のファイルの新しい stat
// （stat 失敗時は undefined）を渡すので、保持処理が現在使われている索引を回収することはない。
function accountManagedProjection(
  index: TranscriptIndex,
  entry: CacheEntry,
  current: ReclaimContext | undefined,
) {
  const projection = managedProjections.get(index);
  if (!projection) return;
  const projectionBytes = estimateManagedProjectionBytes(projection);
  if (cacheAdditionFitsClassBudget(entry, projectionBytes, current)) {
    entry.byteSize = (entry.byteSize ?? 0) + projectionBytes;
  } else {
    managedProjections.delete(index);
  }
}

/**
 * An index over projected records, shaped like the physical one.
 *
 * Selection, navigation anchors, goal positions and branch points all read the
 * index rather than the file, so giving the projection the same shape is what
 * lets paging work on a Managed log without a second copy of those rules. The
 * snapshot identity stays the physical one: the turn reader issues snapshots
 * from it, and a client anchors a page with them.
 *
 * 日本語
 * 投影されたレコードに対する索引で、物理索引と同じ形をしている。
 *
 * 選択、ナビゲーションのアンカー、goal の位置、分岐点はいずれもファイルではなく索引を読むので、
 * 投影に同じ形を与えることで、それらの規則を二重に持たずに Managed ログでもページングが機能する。
 * スナップショットの同一性は物理側のものを保つ: ターンリーダーはそこからスナップショットを発行し、
 * クライアントはそれでページをアンカーする。
 */
function managedPageIndex(
  index: TranscriptIndex,
  records: ChatRecord[],
): TranscriptIndex {
  const sessionId = path.basename(index.filePath, '.jsonl');
  const byUuid = new Map<string, UuidIndexEntry>();
  const branchPointRecords = new Map<string, BranchPointRecord>();
  const goalStatePositions: number[] = [];
  const projectedRecords = new Map<string, ChatRecord>();
  for (const [position, record] of records.entries()) {
    if (
      validateTranscriptRecord(record as unknown as TranscriptRecordInput)
        .record === undefined ||
      record.sessionId !== sessionId
    ) {
      debugLogger.warn(
        `projected record rejected session=${sessionId} position=${position}`,
      );
      throw new SessionTranscriptSnapshotUnavailableError(sessionId);
    }
    // The projection is already the whole record, so the segment carries no
    // offset to read from; its length is what the page byte budget measures.
    // 投影は既にレコード全体なので、セグメントは読み取り元のオフセットを持たない（0 固定）。
    // その長さはページのバイト予算の計測に使われる。
    const entry = newIndexEntry(record, sessionId, [
      {
        offset: 0,
        length: Buffer.byteLength(JSON.stringify(record), 'utf8'),
        sequence: position,
        fragmentIndex: 0,
      },
    ]);
    byUuid.set(record.uuid, entry);
    projectedRecords.set(record.uuid, record);
    appendBranchPointRecord(branchPointRecords, record);
    if (entry.type === 'system' && entry.subtype === 'goal_state') {
      goalStatePositions.push(position);
    }
  }
  const navigationTurns = managedNavigationTurns(records);
  for (const [ordinal, turn] of navigationTurns.entries()) {
    const entry = byUuid.get(turn.turnId);
    if (entry) {
      entry.navigationOrdinal = ordinal;
    }
  }
  const replayUuids = records.map((record) => record.uuid);
  return {
    ...index,
    runtimeUuids: replayUuids,
    replayUuids,
    navigationTurns,
    goalStatePositions,
    // The committed prefix is contiguous by construction, so a projected page
    // never reports a hole the way a broken physical chain does.
    // コミット済みプレフィックスは構造上連続しているので、投影されたページが、壊れた物理チェーンの
    // ように欠落（hole）を報告することはない。
    gaps: [],
    byUuid,
    branchPointsByAssistantUuid: new Map(
      [
        ...resolveBranchPoints(
          replayUuids.flatMap((uuid) => {
            const record = branchPointRecords.get(uuid);
            return record ? [record] : [];
          }),
        ).values(),
      ].map((point) => [point.assistantRecordUuid, point.checkpointUuid]),
    ),
    projectedRecords,
  };
}

const PROMPT_SCAN_RECORD_TYPES = new Set<TranscriptRecordType>([
  'user',
  'assistant',
  'tool_result',
  'system',
]);

interface PromptScanEnvelope {
  uuid: string;
  parentUuid: string | null;
  sessionId: string;
  type: TranscriptRecordType;
  subtype?: string;
  cwd?: string;
  lastUserPromptAt?: string;
}

interface PromptScanNode {
  parentUuid: string | null;
  conversation: boolean;
  metadataReanchor?: boolean;
  lastUserPromptAt?: string;
}

interface PromptTimeResolution {
  snapshot: LastUserPromptSnapshot;
  leafUuid?: string;
  anchorLeafUuid?: string;
  prefixSha256?: string;
  prefixUuidBloom?: SessionPromptTimeUuidBloom;
  managed?: boolean;
  shouldPersistSidecar: boolean;
}

const MAX_PROMPT_TAIL_EXTENSION_RECORDS = 10_000;

function parsePromptScanEnvelope(
  value: unknown,
): PromptScanEnvelope | undefined {
  if (!isObjectRecord(value)) return undefined;
  const uuid = value['uuid'];
  const parentUuid = value['parentUuid'];
  const sessionId = value['sessionId'];
  const type = value['type'];
  if (
    typeof uuid !== 'string' ||
    uuid.length === 0 ||
    (typeof parentUuid !== 'string' && parentUuid !== null) ||
    typeof sessionId !== 'string' ||
    sessionId.length === 0 ||
    typeof type !== 'string' ||
    !PROMPT_SCAN_RECORD_TYPES.has(type as TranscriptRecordType)
  ) {
    return undefined;
  }
  const subtype =
    typeof value['subtype'] === 'string' ? value['subtype'] : undefined;
  const cwd = typeof value['cwd'] === 'string' ? value['cwd'] : undefined;
  let lastUserPromptAt: string | undefined;
  if (type === 'user') {
    const rawTimestamp = value['timestamp'];
    const validTimestamp =
      typeof rawTimestamp === 'string' &&
      Number.isFinite(new Date(rawTimestamp).getTime())
        ? rawTimestamp
        : undefined;
    lastUserPromptAt = userPromptTimestamp({
      type: 'user',
      subtype,
      timestamp: validTimestamp,
      forkedFrom: value['forkedFrom'],
      agentId: value['agentId'],
      isSidechain: value['isSidechain'],
      provenance: value['provenance'],
    } as ChatRecord);
  }
  return {
    uuid,
    parentUuid,
    sessionId,
    type: type as TranscriptRecordType,
    ...(subtype !== undefined ? { subtype } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
    ...(lastUserPromptAt !== undefined ? { lastUserPromptAt } : {}),
  };
}

function estimatePromptScanNodeBytes(
  uuid: string,
  node: PromptScanNode,
): number {
  return (
    INDEX_ENTRY_BASE_BYTES +
    INDEX_HINT_BASE_BYTES * 2 +
    INDEX_MAP_ENTRY_BYTES +
    estimateStringBytes(uuid) * 2 +
    estimateStringBytes(node.parentUuid) +
    estimateStringBytes(node.lastUserPromptAt)
  );
}

function isMetadataReanchorRecord(
  envelope: Pick<PromptScanEnvelope, 'type' | 'subtype'>,
): boolean {
  return (
    envelope.type === 'system' &&
    (envelope.subtype === 'custom_title' ||
      envelope.subtype === 'session_source')
  );
}

function promptTimeFromProjectedRecords(
  records: readonly ChatRecord[],
  sessionId: string,
): string | undefined {
  // projectManagedSessionRecords already validates every record via
  // validateTranscriptRecord; verify session ownership and scan backwards with
  // last-wins UUID semantics without allocating an index-sized Map.
  // projectManagedSessionRecords が既に validateTranscriptRecord で全レコードを検証している。
  // ここではセッションの所有を確認し、索引サイズの Map を確保せずに、UUID の「最後が勝つ
  // （last-wins）」意味論で後ろから走査する。
  for (const [position, record] of records.entries()) {
    if (record.sessionId !== sessionId) {
      debugLogger.warn(
        `projected prompt-time record rejected session=${sessionId} position=${position}`,
      );
      throw new SessionTranscriptSnapshotUnavailableError(sessionId);
    }
  }
  const seen = new Set<string>();
  for (let position = records.length - 1; position >= 0; position--) {
    const record = records[position]!;
    if (seen.has(record.uuid)) continue;
    seen.add(record.uuid);
    const ts = userPromptTimestamp(record);
    if (ts !== undefined) return ts;
  }
  return undefined;
}

function resolveSidecarLeaf(
  leafUuid: string,
  lookup: (uuid: string) =>
    | {
        parentUuid: string | null;
        conversation: boolean;
        metadataReanchor: boolean;
      }
    | undefined,
): { leafUuid: string; anchorLeafUuid?: string } {
  let baseLeafUuid = leafUuid;
  const seen = new Set<string>();
  while (!seen.has(baseLeafUuid)) {
    seen.add(baseLeafUuid);
    const node = lookup(baseLeafUuid);
    if (!node?.metadataReanchor || node.parentUuid === null) break;
    const parentNode = lookup(node.parentUuid);
    if (!parentNode || !parentNode.conversation) break;
    baseLeafUuid = node.parentUuid;
  }
  return baseLeafUuid !== leafUuid
    ? { leafUuid: baseLeafUuid, anchorLeafUuid: leafUuid }
    : { leafUuid: baseLeafUuid };
}

// 【補足】ワークスペース（workspaceCwd）単位でセッショントランスクリプトを読む公開クラス。
// 実体の多くはモジュールレベルの関数とキャッシュ（indexCache など）にあり、このクラスはパス解決・
// カーソル署名・各読み取り API（readPage / readTurnIndexPage / readRestoreProjection /
// getLastUserPromptAt など）の入口を提供する。インスタンスは軽量で、routes/session.ts などでは
// リクエストごとに new される。sessionService.ts は 1 つを保持して使う。
export class SessionTranscriptReader {
  private readonly storage: Storage;

  constructor(
    private readonly workspaceCwd: string,
    private readonly cursorCodec?: SessionTranscriptCursorCodec,
    runtimeBaseDir?: string,
  ) {
    this.storage = new Storage(workspaceCwd, runtimeBaseDir);
  }

  getSessionFilePath(
    sessionId: string,
    archiveState: 'active' | 'archived' = 'active',
  ): string {
    if (!SESSION_TRANSCRIPT_SESSION_ID_PATTERN.test(sessionId)) {
      debugLogger.debug(`invalid session id for transcript read: ${sessionId}`);
      throw makeSessionTranscriptNotFoundError(sessionId);
    }
    return path.join(
      this.storage.getProjectDir(),
      'chats',
      ...(archiveState === 'archived' ? ['archive'] : []),
      `${sessionId}.jsonl`,
    );
  }

  private async readManagedPromptTime(
    sessionId: string,
    filePath: string,
    snapshotSize: number,
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    signal?.throwIfAborted();
    let projection: Awaited<
      ReturnType<typeof readManagedSessionRecordsAndTitle>
    >;
    try {
      projection = await readManagedSessionRecordsAndTitle({
        transcriptPath: filePath,
        runtimeBaseDir: this.storage.getRuntimeBaseDir(),
        sessionKey: localManagedSessionKey(
          this.storage.getProjectRoot(),
          sessionId,
        ),
        maxBytes: snapshotSize,
        maxBodyBytes: getMaxAllReplayBytes(),
        ...(signal !== undefined ? { signal } : {}),
      });
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      if (error instanceof ManagedSessionProjectionLimitError) {
        throw new SessionTranscriptTooLargeError(
          sessionId,
          snapshotSize,
          error.maxBytes,
          {
            dimension: 'replay',
            measuredBytes: error.measuredBytes,
          },
        );
      }
      if (error instanceof ManagedSessionRecordError) {
        throw new SessionTranscriptSnapshotUnavailableError(sessionId);
      }
      throw error;
    }
    signal?.throwIfAborted();
    return promptTimeFromProjectedRecords(projection.records, sessionId);
  }

  private async tryTailExtendPromptTime(params: {
    sessionId: string;
    filePath: string;
    fileIdentity: SessionTranscriptFileIdentity;
    snapshotSize: number;
    lastUpdated: string;
    sidecar: {
      snapshotSize: number;
      lastUserPromptAt: string | null;
      leafUuid: string;
      anchorLeafUuid?: string;
      firstRecordOwner: { sessionId: string; cwd: string };
      prefixSha256?: string;
      prefixUuidBloom?: SessionPromptTimeUuidBloom;
    };
    signal: AbortSignal;
  }): Promise<PromptTimeResolution | undefined> {
    const {
      sessionId,
      filePath,
      fileIdentity,
      snapshotSize,
      lastUpdated,
      sidecar,
      signal,
    } = params;
    // Require both a prefix UUID Bloom filter (zero false negatives against
    // duplicate UUIDs) and a full-prefix SHA-256 digest (rejects any in-place
    // prefix edit before appending).
    // プレフィックス UUID の Bloom フィルタ（重複 UUID に対して偽陰性ゼロ）と、プレフィックス全体の
    // SHA-256 ダイジェスト（追記前のプレフィックスのその場編集をすべて拒否する）の両方を必須とする。
    // 【補足】どちらかがサイドカーに無ければ undefined を返し、呼び出し側
    // （resolvePromptTimeCold()）は scanLastUserPromptAt() による走査にフォールバックする。
    const bloom = sidecar.prefixUuidBloom
      ? decodePromptUuidBloom(sidecar.prefixUuidBloom)
      : undefined;
    if (!bloom || !sidecar.prefixSha256) {
      return undefined;
    }
    let linear = true;
    let hasManagedHeader = false;
    let sessionIdMismatch = false;
    // Accept both legacy-chained metadata records (next record chains off the
    // title/source UUID) and sibling re-anchors (next record chains off the
    // preceding conversation tail) as linear continuations.
    // 従来型の連鎖したメタデータレコード（次のレコードが title/source の UUID から連鎖する）と、
    // 兄弟として再アンカーされたもの（次のレコードが直前の会話末尾から連鎖する）の両方を
    // 線形な続きとして受け入れる。
    let baseLeafUuid = sidecar.leafUuid;
    let anchorLeafUuid = sidecar.anchorLeafUuid;
    let allowedParents = new Set<string>(
      anchorLeafUuid !== undefined
        ? [baseLeafUuid, anchorLeafUuid]
        : [baseLeafUuid],
    );
    let latestPrompt = sidecar.lastUserPromptAt ?? undefined;
    let tailConversationRecords = 0;
    let tailChunks: Buffer[] | undefined = [];
    let tailBufferedBytes = 0;
    let nextPrefixSha256: string | undefined;

    const releaseBuild = await transcriptBuildSemaphore.acquire(signal);
    try {
      signal.throwIfAborted();
      if (
        !(await verifyByteIsNewline(filePath, sidecar.snapshotSize - 1, signal))
      ) {
        return undefined;
      }
      await forEachLineInSnapshot(
        filePath,
        snapshotSize,
        sessionId,
        (line) => {
          if (!linear) return false;
          const text = line.toString('utf8').trim();
          if (text.length === 0) return;
          const parsed = jsonl.parseLineTolerantWithIntegrity<unknown>(
            text,
            filePath,
          );
          for (const value of parsed.records) {
            const envelope = parsePromptScanEnvelope(value);
            if (!envelope) continue;
            if (envelope.sessionId !== sessionId) {
              sessionIdMismatch = true;
            }
            if (envelope.subtype === MANAGED_SESSION_HEADER_SUBTYPE) {
              hasManagedHeader = true;
              linear = false;
              return false;
            }
            if (promptUuidBloomMayContain(bloom, envelope.uuid)) {
              linear = false;
              return false;
            }
            if (!isTranscriptConversationRecord(envelope)) {
              addPromptUuidToBloom(bloom, envelope.uuid);
              continue;
            }
            if (isMetadataReanchorRecord(envelope)) {
              if (
                envelope.parentUuid === null ||
                !allowedParents.has(envelope.parentUuid)
              ) {
                linear = false;
                return false;
              }
              addPromptUuidToBloom(bloom, envelope.uuid);
              allowedParents.add(envelope.uuid);
              anchorLeafUuid = envelope.uuid;
              continue;
            }
            const maxTailRecords =
              maxPromptTailRecordsForTest ?? MAX_PROMPT_TAIL_EXTENSION_RECORDS;
            if (
              tailConversationRecords >= maxTailRecords ||
              envelope.parentUuid === null ||
              !allowedParents.has(envelope.parentUuid)
            ) {
              linear = false;
              return false;
            }
            addPromptUuidToBloom(bloom, envelope.uuid);
            tailConversationRecords += 1;
            baseLeafUuid = envelope.uuid;
            anchorLeafUuid = undefined;
            allowedParents = new Set([envelope.uuid]);
            if (envelope.lastUserPromptAt !== undefined) {
              latestPrompt = envelope.lastUserPromptAt;
            }
          }
          return true;
        },
        {
          startOffset: sidecar.snapshotSize,
          signal,
          onRawChunk: (chunk) => {
            if (!tailChunks || chunk.length === 0) return;
            tailBufferedBytes += chunk.length;
            if (tailBufferedBytes > MAX_TAIL_HASH_BUFFER_BYTES) {
              tailChunks = undefined;
              return;
            }
            tailChunks.push(Buffer.from(chunk));
          },
        },
      );
      if (!linear || hasManagedHeader) {
        return undefined;
      }
      if (sessionIdMismatch) {
        throw new SessionTranscriptSnapshotUnavailableError(sessionId);
      }
      // Verify the entire prefix digest only after the tail passed linear and
      // Bloom checks, so early-invalidating rewinds never spend I/O hashing
      // the prefix.
      // 末尾部分が線形性チェックと Bloom フィルタのチェックを通過した後でのみ、プレフィックス全体の
      // ダイジェストを検証する。こうすると早期に無効と分かる巻き戻し（rewind）でプレフィックスの
      // ハッシュ計算に I/O を費やさずに済む。
      const prefixHash = await verifyPrefixSha256(
        filePath,
        sidecar.snapshotSize,
        sidecar.prefixSha256,
        signal,
      );
      if (!prefixHash) {
        return undefined;
      }
      if (tailChunks !== undefined) {
        for (const chunk of tailChunks) {
          prefixHash.update(chunk);
        }
        nextPrefixSha256 = prefixHash.digest('hex');
      } else if (
        await updateHashFromRange(
          filePath,
          sidecar.snapshotSize,
          snapshotSize,
          prefixHash,
          signal,
        )
      ) {
        nextPrefixSha256 = prefixHash.digest('hex');
      }
    } catch (error) {
      if (isFileMissingError(error)) {
        throw new SessionTranscriptSnapshotUnavailableError(sessionId);
      }
      throw error;
    } finally {
      releaseBuild();
    }

    promptTimeScanModeHookForTest?.({
      filePath,
      mode: 'sidecar_tail',
      startOffset: sidecar.snapshotSize,
      snapshotSize,
    });
    await indexBuildCompleteHookForTest?.(filePath);
    if (
      !(await hasSnapshotSignature(
        filePath,
        fileIdentity,
        snapshotSize,
        lastUpdated,
        true,
      ))
    ) {
      throw new SessionTranscriptSnapshotUnavailableError(sessionId);
    }
    const nextBloom = encodePromptUuidBloom(bloom);
    return {
      snapshot: {
        lastUserPromptAt: latestPrompt,
        firstRecordOwner: sidecar.firstRecordOwner,
      },
      leafUuid: baseLeafUuid,
      ...(anchorLeafUuid !== undefined ? { anchorLeafUuid } : {}),
      ...(nextPrefixSha256 !== undefined
        ? { prefixSha256: nextPrefixSha256 }
        : {}),
      ...(nextBloom !== undefined ? { prefixUuidBloom: nextBloom } : {}),
      managed: false,
      shouldPersistSidecar: true,
    };
  }

  private async scanLastUserPromptAt(params: {
    sessionId: string;
    filePath: string;
    fileIdentity: SessionTranscriptFileIdentity;
    snapshotSize: number;
    lastUpdated: string;
    signal: AbortSignal;
  }): Promise<PromptTimeResolution> {
    const {
      sessionId,
      filePath,
      fileIdentity,
      snapshotSize,
      lastUpdated,
      signal,
    } = params;
    const maxIndexEstimateBytes = getMaxIndexEstimateBytes();
    const buildHeapUsedStart = process.memoryUsage().heapUsed;
    const heapSizeLimit = getHeapStatistics().heap_size_limit;
    const availableHeapBytes = Math.max(0, heapSizeLimit - buildHeapUsedStart);
    const remainingHeapBudget =
      availableHeapBudgetForTest ??
      Math.max(64 * 1024, Math.floor(availableHeapBytes / 2));
    const estimatedOldSpaceAvailableBytes = Math.max(
      0,
      availableHeapBytes - 96 * 1024 * 1024,
    );
    const maxHeapGrowthBytes =
      availableHeapBudgetForTest ??
      Math.max(
        64 * 1024,
        Math.min(
          Math.floor((availableHeapBytes * 5) / 8),
          Math.floor((estimatedOldSpaceAvailableBytes * 3) / 4),
        ),
      );
    const maxIndexBuildBytes = Math.min(
      maxIndexEstimateBytes,
      remainingHeapBudget,
    );
    const transientHeapPressure =
      availableHeapBudgetForTest !== undefined
        ? remainingHeapBudget < maxIndexEstimateBytes
        : remainingHeapBudget < maxIndexEstimateBytes &&
          buildHeapUsedStart >= Math.floor(heapSizeLimit / 4);

    let estimatedBytes =
      INDEX_ENTRY_BASE_BYTES +
      INDEX_CONTAINER_BASE_BYTES * 2 +
      estimateStringBytes(filePath);
    const nodes = new Map<string, PromptScanNode>();
    let recordCount = 0;
    let leafUuid: string | undefined;
    let firstRecordOwner: Pick<ChatRecord, 'sessionId' | 'cwd'> | undefined;
    let hasManagedHeader = false;
    let sessionIdMismatch = false;
    let timestamp: string | undefined;
    const prefixHash = crypto.createHash('sha256');

    const releaseBuild = await transcriptBuildSemaphore.acquire(signal);
    try {
      signal.throwIfAborted();
      try {
        await forEachLineInSnapshot(
          filePath,
          snapshotSize,
          sessionId,
          (line) => {
            const text = line.toString('utf8').trim();
            if (text.length === 0) return;
            const parsed = jsonl.parseLineTolerantWithIntegrity<unknown>(
              text,
              filePath,
            );
            for (const value of parsed.records) {
              const envelope = parsePromptScanEnvelope(value);
              if (!envelope) continue;
              recordCount += 1;
              if (firstRecordOwner === undefined) {
                firstRecordOwner = {
                  sessionId: envelope.sessionId,
                  cwd: envelope.cwd as string,
                };
              }
              if (envelope.sessionId !== sessionId) {
                sessionIdMismatch = true;
              }
              if (envelope.subtype === MANAGED_SESSION_HEADER_SUBTYPE) {
                hasManagedHeader = true;
              }
              const conversation = isTranscriptConversationRecord(envelope);
              const metadataReanchor = isMetadataReanchorRecord(envelope);
              if (conversation) {
                leafUuid = envelope.uuid;
              }
              if (!nodes.has(envelope.uuid)) {
                const node: PromptScanNode = {
                  parentUuid: envelope.parentUuid,
                  conversation,
                  ...(metadataReanchor ? { metadataReanchor: true } : {}),
                  ...(envelope.lastUserPromptAt !== undefined
                    ? { lastUserPromptAt: envelope.lastUserPromptAt }
                    : {}),
                };
                nodes.set(envelope.uuid, node);
                estimatedBytes += estimatePromptScanNodeBytes(
                  envelope.uuid,
                  node,
                );
              }
              if (estimatedBytes > maxIndexBuildBytes) {
                const retryable =
                  transientHeapPressure &&
                  estimatedBytes <= maxIndexEstimateBytes;
                throw new SessionTranscriptTooLargeError(
                  sessionId,
                  snapshotSize,
                  maxIndexBuildBytes,
                  {
                    dimension: 'index',
                    measuredBytes: estimatedBytes,
                    ...(retryable ? { retryable: true } : {}),
                  },
                );
              }
              if ((recordCount & 1023) === 1) {
                const heapGrowth =
                  process.memoryUsage().heapUsed - buildHeapUsedStart;
                if (heapGrowth > maxHeapGrowthBytes) {
                  throw new SessionTranscriptTooLargeError(
                    sessionId,
                    snapshotSize,
                    maxHeapGrowthBytes,
                    {
                      dimension: 'index',
                      measuredBytes: heapGrowth,
                      retryable: true,
                    },
                  );
                }
              }
            }
          },
          {
            signal,
            onRawChunk: (chunk) => {
              if (chunk.length > 0) prefixHash.update(chunk);
            },
          },
        );
      } catch (error) {
        if (isFileMissingError(error)) {
          throw new SessionTranscriptSnapshotUnavailableError(sessionId);
        }
        throw error;
      }

      if (sessionIdMismatch) {
        throw new SessionTranscriptSnapshotUnavailableError(sessionId);
      }
      if (!leafUuid || !firstRecordOwner) {
        throw new EmptySessionTranscriptError(sessionId);
      }

      if (hasManagedHeader) {
        signal.throwIfAborted();
        timestamp = await this.readManagedPromptTime(
          sessionId,
          filePath,
          snapshotSize,
          signal,
        );
      } else {
        const visited = new Set<string>();
        let currentUuid: string | null = leafUuid;
        while (currentUuid !== null && !visited.has(currentUuid)) {
          visited.add(currentUuid);
          const node = nodes.get(currentUuid);
          if (!node || !node.conversation) break;
          if (node.lastUserPromptAt !== undefined) {
            timestamp = node.lastUserPromptAt;
            break;
          }
          currentUuid = node.parentUuid;
        }
      }

      const finalHeapGrowth =
        process.memoryUsage().heapUsed - buildHeapUsedStart;
      if (finalHeapGrowth > maxHeapGrowthBytes) {
        throw new SessionTranscriptTooLargeError(
          sessionId,
          snapshotSize,
          maxHeapGrowthBytes,
          {
            dimension: 'index',
            measuredBytes: finalHeapGrowth,
            retryable: true,
          },
        );
      }
    } finally {
      releaseBuild();
    }

    promptTimeScanModeHookForTest?.({
      filePath,
      mode: hasManagedHeader ? 'managed_scan' : 'lightweight_scan',
      startOffset: 0,
      snapshotSize,
    });
    await indexBuildCompleteHookForTest?.(filePath);
    if (
      !(await hasSnapshotSignature(
        filePath,
        fileIdentity,
        snapshotSize,
        lastUpdated,
        true,
      ))
    ) {
      throw new SessionTranscriptSnapshotUnavailableError(sessionId);
    }
    const prefixUuidBloom = hasManagedHeader
      ? undefined
      : buildPromptUuidBloom(nodes.keys(), nodes.size);
    const prefixSha256 = hasManagedHeader
      ? undefined
      : prefixHash.digest('hex');
    const resolvedLeaf = hasManagedHeader
      ? { leafUuid }
      : resolveSidecarLeaf(leafUuid, (uuid) => {
          const node = nodes.get(uuid);
          return node
            ? {
                parentUuid: node.parentUuid,
                conversation: node.conversation,
                metadataReanchor: node.metadataReanchor === true,
              }
            : undefined;
        });
    return {
      snapshot: {
        lastUserPromptAt: timestamp,
        firstRecordOwner,
      },
      leafUuid: resolvedLeaf.leafUuid,
      ...(resolvedLeaf.anchorLeafUuid !== undefined
        ? { anchorLeafUuid: resolvedLeaf.anchorLeafUuid }
        : {}),
      ...(prefixSha256 !== undefined ? { prefixSha256 } : {}),
      ...(prefixUuidBloom !== undefined ? { prefixUuidBloom } : {}),
      managed: hasManagedHeader,
      shouldPersistSidecar: true,
    };
  }

  private async resolvePromptTimeCold(params: {
    sessionId: string;
    filePath: string;
    fileIdentity: SessionTranscriptFileIdentity;
    snapshotSize: number;
    lastUpdated: string;
    signal: AbortSignal;
  }): Promise<PromptTimeResolution> {
    const {
      sessionId,
      filePath,
      fileIdentity,
      snapshotSize,
      lastUpdated,
      signal,
    } = params;
    signal.throwIfAborted();

    // Reuse an already warm exact-match dense index before touching disk.
    // ディスクに触れる前に、キーが完全一致する温まった（キャッシュ済みの）密な索引があれば再利用する。
    const indexKey = makeCacheKey(
      filePath,
      fileIdentity,
      snapshotSize,
      lastUpdated,
    );
    const cachedIndexEntry = indexCache.get(indexKey);
    if (cachedIndexEntry?.value && cachedIndexEntry.expiresAt > Date.now()) {
      const index = cachedIndexEntry.value;
      const [firstRecord] = await readAggregatedRecords(index, [
        index.firstRecordUuid,
      ]);
      signal.throwIfAborted();
      if (!firstRecord) {
        throw new SessionTranscriptSnapshotUnavailableError(sessionId);
      }
      const managed = indexHasManagedHeader(index);
      const timestamp = managed
        ? promptTimeFromProjectedRecords(
            await this.readManagedRecords(
              sessionId,
              index,
              { signal },
              getMaxAllReplayBytes(),
            ),
            sessionId,
          )
        : lastUserPromptFromIndex(index);
      signal.throwIfAborted();
      if (
        !(await hasSnapshotSignature(
          filePath,
          fileIdentity,
          snapshotSize,
          lastUpdated,
          true,
        ))
      ) {
        throw new SessionTranscriptSnapshotUnavailableError(sessionId);
      }
      const indexIncrementalState = incrementalIndexStates.get(index);
      const prefixSha256 =
        !managed && indexIncrementalState
          ? indexIncrementalState.prefixSha256
          : undefined;
      const prefixUuidBloom = managed
        ? undefined
        : buildPromptUuidBloom(index.byUuid.keys(), index.byUuid.size);
      const resolvedLeaf = managed
        ? { leafUuid: index.leafUuid }
        : resolveSidecarLeaf(index.leafUuid, (uuid) => {
            const entry = index.byUuid.get(uuid);
            return entry
              ? {
                  parentUuid: entry.parentUuid,
                  conversation: isTranscriptConversationRecord(entry),
                  metadataReanchor: isMetadataReanchorRecord(entry),
                }
              : undefined;
          });
      promptTimeScanModeHookForTest?.({
        filePath,
        mode: 'index_cache',
        startOffset: snapshotSize,
        snapshotSize,
      });
      return {
        snapshot: {
          lastUserPromptAt: timestamp,
          firstRecordOwner: {
            sessionId: firstRecord.sessionId,
            cwd: firstRecord.cwd,
          },
        },
        leafUuid: resolvedLeaf.leafUuid,
        ...(resolvedLeaf.anchorLeafUuid !== undefined
          ? { anchorLeafUuid: resolvedLeaf.anchorLeafUuid }
          : {}),
        ...(prefixSha256 !== undefined ? { prefixSha256 } : {}),
        ...(prefixUuidBloom !== undefined ? { prefixUuidBloom } : {}),
        managed,
        shouldPersistSidecar: true,
      };
    }

    const sidecarPath = sessionPromptTimeSidecarPath(
      path.dirname(filePath),
      sessionId,
    );
    const sidecar = await readSessionPromptTimeSidecarAsync(sidecarPath, {
      signal,
    });
    if (sidecar && sameFileIdentity(sidecar.fileIdentity, fileIdentity)) {
      if (
        snapshotSize === sidecar.snapshotSize &&
        lastUpdated === sidecar.lastUpdated
      ) {
        promptTimeScanModeHookForTest?.({
          filePath,
          mode: 'sidecar_exact',
          startOffset: snapshotSize,
          snapshotSize,
        });
        return {
          snapshot: {
            lastUserPromptAt: sidecar.lastUserPromptAt ?? undefined,
            firstRecordOwner: sidecar.firstRecordOwner,
          },
          leafUuid: sidecar.leafUuid,
          managed: sidecar.managed ?? false,
          shouldPersistSidecar: false,
        };
      }
      if (
        fileIdentity.ino !== 0 &&
        snapshotSize > sidecar.snapshotSize &&
        !sidecar.managed
      ) {
        const extended = await this.tryTailExtendPromptTime({
          sessionId,
          filePath,
          fileIdentity,
          snapshotSize,
          lastUpdated,
          sidecar,
          signal,
        });
        if (extended) return extended;
      }
    }

    return this.scanLastUserPromptAt({
      sessionId,
      filePath,
      fileIdentity,
      snapshotSize,
      lastUpdated,
      signal,
    });
  }

  private async maybePersistPromptTimeSidecar(
    entry: LastUserPromptCacheEntry,
    filePath: string,
    sessionId: string,
    key: string,
    readOptions: LastUserPromptReadOptions,
  ): Promise<void> {
    if (readOptions.allowSidecarWrite === false) return;
    const pending = entry.pendingSidecar;
    if (!pending) return;
    if (promptTimeScope(filePath, this.workspaceCwd).get(key) !== entry) return;
    const ownerMatches = readOptions.validateFirstRecord
      ? await readOptions.validateFirstRecord(pending.firstRecordOwner)
      : pending.firstRecordOwner.sessionId.toLowerCase() ===
          sessionId.toLowerCase() &&
        pending.firstRecordOwner.cwd === this.workspaceCwd;
    if (!ownerMatches) return;
    const sidecarPath = sessionPromptTimeSidecarPath(
      path.dirname(filePath),
      sessionId,
    );
    const [currentStats, existing] = await Promise.all([
      fsp.stat(filePath).catch(() => undefined),
      readSessionPromptTimeSidecarAsync(sidecarPath),
    ]);
    if (promptTimeScope(filePath, this.workspaceCwd).get(key) !== entry) return;
    if (entry.pendingSidecar !== pending) return;
    entry.pendingSidecar = undefined;
    if (
      !currentStats ||
      !sameFileIdentity(
        fileIdentityFromStats(currentStats),
        pending.fileIdentity,
      ) ||
      currentStats.size < pending.snapshotSize
    ) {
      return;
    }
    if (
      existing &&
      existing.fileIdentity.dev === pending.fileIdentity.dev &&
      existing.fileIdentity.ino === pending.fileIdentity.ino &&
      existing.snapshotSize > pending.snapshotSize &&
      currentStats.size >= existing.snapshotSize
    ) {
      return;
    }
    if (!writeSessionPromptTimeSidecar(sidecarPath, pending)) {
      debugLogger.debug(
        `prompt-time sidecar write skipped session=${sessionId} path=${sidecarPath}`,
      );
    }
  }

  // 【補足】セッションの「最後のユーザー入力時刻」を返す（セッション一覧の情報付加などに使う）。
  // 安い手段から順に試す: プロセス内キャッシュ（promptTimeScope）→ resolvePromptTimeCold() で
  // 温まった索引キャッシュ → サイドカーファイルの完全一致 → サイドカー以降の追記分だけ検証する
  // tryTailExtendPromptTime() → scanLastUserPromptAt() による走査。
  // sessionService.ts 経由で cli/src/serve/server/session-list.ts などから呼ばれる。
  async getLastUserPromptAt(
    sessionId: string,
    archiveState: 'active' | 'archived' = 'active',
    readOptions: LastUserPromptReadOptions = {},
  ): Promise<string | undefined> {
    readOptions.signal?.throwIfAborted();
    const filePath = this.getSessionFilePath(sessionId, archiveState);
    let lastUserPromptCache = promptTimeScope(filePath, this.workspaceCwd);
    const key = JSON.stringify([filePath, this.workspaceCwd]);
    const warm = readOptions.preferCache
      ? lastUserPromptCache.get(key)
      : undefined;
    if (warm && !warm.task?.aborted()) {
      let snapshot = warm.task
        ? await warm.task.attach(readOptions.signal)
        : await warm.snapshot;
      let activeEntry = warm;
      const current = promptTimeScope(filePath, this.workspaceCwd).get(key);
      if (current && current !== warm && !current.task?.aborted()) {
        activeEntry = current;
        snapshot = current.task
          ? await current.task.attach(readOptions.signal)
          : await current.snapshot;
      }
      await this.maybePersistPromptTimeSidecar(
        activeEntry,
        filePath,
        sessionId,
        key,
        readOptions,
      );
      return readOptions.validateFirstRecord &&
        (!snapshot.firstRecordOwner ||
          !(await readOptions.validateFirstRecord(snapshot.firstRecordOwner)))
        ? undefined
        : snapshot.lastUserPromptAt;
    }
    const stats = await fsp.stat(filePath);
    readOptions.signal?.throwIfAborted();
    lastUserPromptCache = promptTimeScope(filePath, this.workspaceCwd);
    const fileIdentity = fileIdentityFromStats(stats);
    const lastUpdated = new Date(stats.mtimeMs).toISOString();
    const cached = lastUserPromptCache.get(key);
    if (
      cached &&
      !cached.task?.aborted() &&
      fileIdentity.ino === 0 &&
      cached.fileIdentity.ino === 0 &&
      (stats.size !== cached.size || lastUpdated !== cached.lastUpdated)
    )
      return undefined;
    if (
      cached &&
      !cached.task?.aborted() &&
      sameFileIdentity(cached.fileIdentity, fileIdentity) &&
      stats.size >= cached.size &&
      (stats.size !== cached.size || lastUpdated === cached.lastUpdated)
    ) {
      lastUserPromptCache.delete(key);
      lastUserPromptCache.set(key, cached);
      let snapshot = cached.task
        ? await cached.task.attach(readOptions.signal)
        : await cached.snapshot;
      let activeEntry = cached;
      const current = promptTimeScope(filePath, this.workspaceCwd).get(key);
      if (current && current !== cached && !current.task?.aborted()) {
        activeEntry = current;
        snapshot = current.task
          ? await current.task.attach(readOptions.signal)
          : await current.snapshot;
      }
      cached.size = stats.size;
      cached.lastUpdated = lastUpdated;
      await this.maybePersistPromptTimeSidecar(
        activeEntry,
        filePath,
        sessionId,
        key,
        readOptions,
      );
      return readOptions.validateFirstRecord &&
        (!snapshot.firstRecordOwner ||
          !(await readOptions.validateFirstRecord(snapshot.firstRecordOwner)))
        ? undefined
        : snapshot.lastUserPromptAt;
    }
    // Preserve the base O(1) behavior of session-list enrichment on very
    // large transcripts. Restore/paging reads use the expanded limit below;
    // prompt timestamps are optional metadata, not worth an entire index scan.
    // 非常に大きなトランスクリプトでも、セッション一覧の情報付加（enrichment）が base と同じ
    // O(1) の挙動を保つようにする。復元/ページングの読み取りは下の拡張された上限を使う。
    // プロンプト時刻は任意のメタデータであり、索引全体を走査する価値はない。
    if (stats.size > SESSION_TRANSCRIPT_MAX_PROMPT_TIME_BYTES) return undefined;

    const owner: { entry?: LastUserPromptCacheEntry } = {};
    const clearIfOwned = () => {
      if (!owner.entry) return;
      const currentScope = promptTimeScope(filePath, this.workspaceCwd);
      if (currentScope.get(key) === owner.entry) currentScope.delete(key);
    };
    const task = createSharedAbortableTask<LastUserPromptSnapshot>(
      async (taskSignal) => {
        try {
          let resolved: PromptTimeResolution;
          try {
            resolved = await this.resolvePromptTimeCold({
              sessionId,
              filePath,
              fileIdentity,
              snapshotSize: stats.size,
              lastUpdated,
              signal: taskSignal,
            });
          } catch (error) {
            if (taskSignal.aborted) throw error;
            if (
              error instanceof SessionTranscriptTooLargeError &&
              error.retryable === true
            ) {
              // Memory available to this process may change. Do not retain a
              // missing prompt timestamp until the session file is rewritten.
              // このプロセスで使えるメモリ量は変わり得る。セッションファイルが書き換わるまで
              // 「プロンプト時刻なし」という結果を保持し続けてはならない（再試行可能なため）。
              throw error;
            }
            if (
              (error instanceof EmptySessionTranscriptError ||
                error instanceof SessionTranscriptTooLargeError ||
                error instanceof SessionTranscriptPageTooLargeError) &&
              (await hasSnapshotSignature(
                filePath,
                fileIdentity,
                stats.size,
                lastUpdated,
                true,
              ))
            ) {
              return {};
            }
            throw error;
          }

          if (
            owner.entry &&
            resolved.shouldPersistSidecar &&
            resolved.leafUuid &&
            resolved.snapshot.firstRecordOwner &&
            promptTimeScope(filePath, this.workspaceCwd).get(key) ===
              owner.entry
          ) {
            owner.entry.pendingSidecar = {
              fileIdentity,
              snapshotSize: stats.size,
              lastUpdated,
              lastUserPromptAt: resolved.snapshot.lastUserPromptAt ?? null,
              leafUuid: resolved.leafUuid,
              ...(resolved.anchorLeafUuid !== undefined
                ? { anchorLeafUuid: resolved.anchorLeafUuid }
                : {}),
              firstRecordOwner: resolved.snapshot.firstRecordOwner,
              ...(resolved.prefixSha256 !== undefined
                ? { prefixSha256: resolved.prefixSha256 }
                : {}),
              ...(resolved.prefixUuidBloom !== undefined
                ? { prefixUuidBloom: resolved.prefixUuidBloom }
                : {}),
              ...(resolved.managed ? { managed: true } : {}),
            };
            await this.maybePersistPromptTimeSidecar(
              owner.entry,
              filePath,
              sessionId,
              key,
              readOptions,
            );
          }

          return resolved.snapshot;
        } catch (error) {
          clearIfOwned();
          throw error;
        }
      },
      clearIfOwned,
    );
    const entry: LastUserPromptCacheEntry = {
      fileIdentity,
      size: stats.size,
      lastUpdated,
      snapshot: task.promise,
      task,
    };
    owner.entry = entry;
    lastUserPromptCache.set(key, entry);
    trimPromptTimeScopes();
    let snapshot = await task.attach(readOptions.signal);
    const current = promptTimeScope(filePath, this.workspaceCwd).get(key);
    if (current && current !== entry && !current.task?.aborted()) {
      snapshot = current.task
        ? await current.task.attach(readOptions.signal)
        : await current.snapshot;
    }
    return readOptions.validateFirstRecord &&
      (!snapshot.firstRecordOwner ||
        !(await readOptions.validateFirstRecord(snapshot.firstRecordOwner)))
      ? undefined
      : snapshot.lastUserPromptAt;
  }

  invalidateLastUserPromptAt(sessionId: string): void {
    for (const state of ['active', 'archived'] as const) {
      const filePath = this.getSessionFilePath(sessionId, state);
      const key = JSON.stringify([filePath, this.workspaceCwd]);
      lastUserPromptUpdates.delete(key);
      promptTimeScope(filePath, this.workspaceCwd).delete(key);
    }
  }

  async setLastUserPromptAt(
    sessionId: string,
    timestamp: string | undefined,
  ): Promise<void> {
    const filePath = this.getSessionFilePath(sessionId);
    let lastUserPromptCache = promptTimeScope(filePath, this.workspaceCwd);
    const key = JSON.stringify([filePath, this.workspaceCwd]);
    if (timestamp === undefined) {
      this.invalidateLastUserPromptAt(sessionId);
      return;
    }
    const update = {};
    lastUserPromptUpdates.set(key, update);
    try {
      const stats = await fsp.stat(filePath);
      if (lastUserPromptUpdates.get(key) !== update) return;
      lastUserPromptCache = promptTimeScope(filePath, this.workspaceCwd);
      lastUserPromptCache.delete(key);
      lastUserPromptCache.set(key, {
        fileIdentity: fileIdentityFromStats(stats),
        size: stats.size,
        lastUpdated: new Date(stats.mtimeMs).toISOString(),
        snapshot: Promise.resolve({
          lastUserPromptAt: timestamp,
          firstRecordOwner: { sessionId, cwd: this.workspaceCwd },
        }),
      });
      trimPromptTimeScopes();
    } catch (error) {
      if (lastUserPromptUpdates.get(key) === update)
        promptTimeScope(filePath, this.workspaceCwd).delete(key);
      throw error;
    } finally {
      if (lastUserPromptUpdates.get(key) === update)
        lastUserPromptUpdates.delete(key);
    }
  }

  private decodeSnapshot(snapshot: string): SessionTranscriptSnapshotState {
    return (
      this.cursorCodec?.decodeSnapshot(snapshot) ??
      decodeSessionTranscriptSnapshot(snapshot, this.workspaceCwd)
    );
  }

  private encodeSnapshot(state: SessionTranscriptSnapshotState): string {
    return (
      this.cursorCodec?.encodeSnapshot(state) ??
      encodeSessionTranscriptSnapshot(state, this.workspaceCwd)
    );
  }

  private async readTurnIndexSnapshot(
    sessionId: string,
    encodedSnapshot?: string,
    signal?: AbortSignal,
  ) {
    signal?.throwIfAborted();
    const snapshot =
      encodedSnapshot === undefined
        ? undefined
        : this.decodeSnapshot(encodedSnapshot);
    if (snapshot && snapshot.sessionId !== sessionId) {
      throw new InvalidSessionTranscriptCursorError();
    }

    const filePath = this.getSessionFilePath(sessionId);
    const stats = await fsp.stat(filePath);
    signal?.throwIfAborted();
    const currentIdentity = fileIdentityFromStats(stats);
    const snapshotSize = snapshot?.snapshotSize ?? stats.size;
    const fileIdentity = snapshot?.fileIdentity ?? currentIdentity;
    if (
      stats.size < snapshotSize ||
      !sameFileIdentity(currentIdentity, fileIdentity) ||
      (snapshot &&
        stats.size === snapshotSize &&
        new Date(stats.mtimeMs).toISOString() !== snapshot.lastUpdated)
    ) {
      throw new SessionTranscriptSnapshotUnavailableError(sessionId);
    }
    const lastUpdated =
      snapshot?.lastUpdated ?? new Date(stats.mtimeMs).toISOString();

    let index: TranscriptIndex | undefined;
    try {
      index = await getCachedIndex({
        filePath,
        fileIdentity,
        snapshotSize,
        lastUpdated,
        signal,
      });
    } catch (error) {
      if (!(error instanceof EmptySessionTranscriptError)) throw error;
    }
    if (snapshot && snapshot.leafUuid !== (index?.leafUuid ?? '')) {
      throw new SessionTranscriptSnapshotUnavailableError(sessionId);
    }

    const startTime = index?.startTime ?? snapshot?.startTime ?? lastUpdated;
    const snapshotState: SessionTranscriptSnapshotState = {
      v: SESSION_TRANSCRIPT_TURN_INDEX_VERSION,
      kind: 'turn_index',
      sessionId,
      fileIdentity,
      snapshotSize,
      leafUuid: index?.leafUuid ?? '',
      startTime,
      lastUpdated,
    };
    return { index, snapshotState };
  }

  // 【補足】ナビゲーション用のターン一覧（ユーザー入力ごとの見出し）をページ単位で返す。結果には
  // 署名付きスナップショット文字列が付き、後続の readPage({ snapshot, atRecordId }) で同じ時点の
  // ファイル内容に固定したまま該当ターンへジャンプできる。routes/session.ts、session-tool-calls.ts、
  // acpAgent.ts から呼ばれる。
  async readTurnIndexPage(
    sessionId: string,
    options: SessionTranscriptReadTurnIndexOptions = {},
  ): Promise<SessionTranscriptTurnIndexPage> {
    const limit = normalizeLimit(options.limit);
    if (options.start !== undefined && options.snapshot === undefined) {
      throw new InvalidSessionTranscriptCursorError();
    }
    if (
      options.start !== undefined &&
      !isFiniteNonNegativeInteger(options.start)
    ) {
      throw new RangeError('Transcript turn index start must be non-negative');
    }
    const { index, snapshotState } = await this.readTurnIndexSnapshot(
      sessionId,
      options.snapshot,
      options.signal,
    );
    options.signal?.throwIfAborted();
    const { startTime, lastUpdated } = snapshotState;
    const projected =
      index !== undefined && indexHasManagedHeader(index)
        ? await this.readManagedRecords(sessionId, index, {
            signal: options.signal,
          })
        : undefined;
    options.signal?.throwIfAborted();
    const navigationTurns = projected
      ? managedNavigationTurns(projected)
      : (index?.navigationTurns ?? []);
    const totalTurns = navigationTurns.length;
    const start =
      options.start ?? Math.max(0, totalTurns - Math.min(limit, totalTurns));
    if (start > totalTurns) {
      throw new InvalidSessionTranscriptCursorError();
    }
    const selectedTurns = navigationTurns.slice(start, start + limit);
    const selectedUuids = selectedTurns.flatMap((turn) => [
      turn.turnId,
      ...(turn.finalAssistantRecordId ? [turn.finalAssistantRecordId] : []),
    ]);
    const selectedKinds = new Map(
      selectedTurns.map((turn) => [turn.turnId, turn.kind]),
    );
    const selectedAssistantUuids = new Set(
      selectedTurns.flatMap((turn) =>
        turn.finalAssistantRecordId ? [turn.finalAssistantRecordId] : [],
      ),
    );
    const labels = new Map<string, { label: string; timestamp?: string }>();
    const details = new Map<string, string>();
    const collectPreview = (record: ChatRecord): void => {
      const kind = selectedKinds.get(record.uuid);
      if (kind) {
        labels.set(record.uuid, {
          label: projectNavigationLabel(record, kind),
          ...(record.timestamp ? { timestamp: record.timestamp } : {}),
        });
      }
      if (selectedAssistantUuids.has(record.uuid)) {
        const detail = projectNavigationDetail(record);
        if (detail) details.set(record.uuid, detail);
      }
    };
    options.signal?.throwIfAborted();
    if (projected) {
      const wanted = new Set(selectedUuids);
      for (const record of projected) {
        if (wanted.has(record.uuid)) collectPreview(record);
      }
    } else if (index) {
      await forEachAggregatedRecord(
        index,
        [...new Set(selectedUuids)],
        collectPreview,
      );
    }
    options.signal?.throwIfAborted();
    const turns = selectedTurns.map((turn, offset) => {
      const preview = labels.get(turn.turnId);
      const historyPromptId = projected
        ? undefined
        : index?.byUuid.get(turn.turnId)?.turnHint.turnPromptId;
      const detail = turn.finalAssistantRecordId
        ? details.get(turn.finalAssistantRecordId)
        : undefined;
      return {
        ordinal: start + offset,
        turnId: turn.turnId,
        kind: turn.kind,
        ...(turn.promptId ? { promptId: turn.promptId } : {}),
        ...(historyPromptId ? { historyPromptId } : {}),
        ...(preview?.timestamp ? { timestamp: preview.timestamp } : {}),
        label: preview
          ? preview.label
          : turn.kind === 'scheduled'
            ? 'Scheduled prompt'
            : turn.kind === 'realtime'
              ? 'Realtime message'
              : 'Prompt',
        ...(detail ? { detail } : {}),
      } satisfies SessionTranscriptNavigationTurn;
    });

    return {
      v: SESSION_TRANSCRIPT_TURN_INDEX_VERSION,
      sessionId,
      snapshot: this.encodeSnapshot(snapshotState),
      totalTurns,
      start,
      turns,
      startTime,
      lastUpdated,
    };
  }

  // 【補足】指定ターン（promptId）のフック実行記録をページ単位で返す。集約結果は条件が合えば
  // キャッシュエントリの hookTurns に保持される。packages/cli/src/serve/routes/session.ts から呼ばれる。
  async readTurnHooksPage(
    sessionId: string,
    promptId: string,
    options: SessionTranscriptReadTurnIndexOptions = {},
  ): Promise<HookTurnPage | undefined> {
    options.signal?.throwIfAborted();
    const limit = normalizeLimit(options.limit ?? 50);
    const start = options.start ?? 0;
    if (
      (options.start !== undefined && options.snapshot === undefined) ||
      !isFiniteNonNegativeInteger(start)
    )
      throw new InvalidSessionTranscriptCursorError();
    const { index, snapshotState } = await this.readTurnIndexSnapshot(
      sessionId,
      options.snapshot,
      options.signal,
    );
    options.signal?.throwIfAborted();
    if (!index) return undefined;
    const base = {
      sessionId,
      promptId,
      snapshot: this.encodeSnapshot(snapshotState),
      start,
    };
    if (indexHasManagedHeader(index)) {
      return {
        ...base,
        totalExecutions: 0,
        executions: [],
        summary: null,
        coverage: 'unsupported',
      };
    }
    const cacheKey = makeCacheKey(
      index.filePath,
      index.fileIdentity,
      index.snapshotSize,
      index.lastUpdated,
    );
    const cached = indexCache.get(cacheKey);
    let turn =
      cached?.value === index ? cached.hookTurns?.get(promptId) : undefined;
    if (!turn) {
      const executionsById = new Map<string, HookExecutionEntry>();
      let partial = !index.sourceReadComplete || index.gaps.length > 0;
      await forEachAggregatedRecord(
        index,
        index.replayUuids.filter(
          (uuid) =>
            index.byUuid.get(uuid)?.turnHint.hookTurn?.promptId === promptId,
        ),
        (record) => {
          const value = (
            record.systemPayload as UiTelemetryRecordPayload | undefined
          )?.uiEvent;
          if (value?.['event.name'] !== 'hook_lifecycle') return;
          const event = parseHookLifecycle(value);
          if (!event) {
            partial = true;
            return;
          }
          if (event.sessionId !== sessionId || event.promptId !== promptId) {
            partial = true;
            return;
          }
          executionsById.set(
            event.executionId,
            mergeHookExecution(
              executionsById.get(event.executionId),
              event,
              'replay',
            ),
          );
        },
      );
      if (
        executionsById.size === 0 &&
        !index.replayUuids.some(
          (uuid) => index.byUuid.get(uuid)?.turnHint.turnPromptId === promptId,
        )
      )
        return undefined;
      const entries = [...executionsById.values()].sort(
        (a, b) =>
          a.event.startedAt - b.event.startedAt ||
          a.event.executionId.localeCompare(b.event.executionId),
      );
      partial ||= entries.some(
        (entry) => entry.conflicted || entry.status === 'unknown',
      );
      turn = {
        executions: entries,
        summary: entries.length > 0 ? summarizeHookExecutions(entries) : null,
        coverage: partial
          ? 'partial'
          : entries.length > 0
            ? 'recorded'
            : 'unrecorded',
      };
      if (
        cached?.value === index &&
        indexCache.get(cacheKey) === cached &&
        !cached.hookTurns?.has(promptId)
      ) {
        const byteSize =
          INDEX_CONTAINER_BASE_BYTES +
          INDEX_MAP_ENTRY_BYTES +
          entries.length *
            (INDEX_ENTRY_BASE_BYTES + INDEX_CONTAINER_SLOT_BYTES) +
          estimateStringBytes(promptId) +
          estimateStringBytes(JSON.stringify(turn));
        // Account against the entry's post-add budget class: an oversized
        // index cached elsewhere must not block hook retention on shared
        // entries, and an aggregate that pushes a shared entry past the
        // shared budget moves it into the oversized class. The snapshot is
        // frozen: reclaim compares candidates against a fresh stat of the
        // live file, so an in-place truncation under the read cannot make
        // the current full index look like a historical prefix.
        // エントリの「追加後の」予算クラスで計上する: 別の場所でキャッシュされた大きすぎる索引が
        // 共有エントリでのフック保持を妨げてはならず、また集約によって共有エントリが共有予算を
        // 超えた場合はそのエントリを大きすぎる（oversized）クラスへ移す。スナップショットは固定
        // されている: 回収（reclaim）は候補を現在のファイルの新しい stat と比較するので、読み取り中に
        // その場で切り詰めが起きても、現在の完全な索引が過去のプレフィックスに見えることはない。
        const current = await frozenReclaimContext(index.filePath);
        // The stat yielded; re-check slot ownership and concurrent
        // retention before the synchronous fit/reclaim/write tail.
        // stat の await で処理が譲られたので、同期的な「収まるか判定/回収/書き込み」の
        // 後半処理に入る前に、枠の所有権と並行保持を再確認する。
        if (
          indexCache.get(cacheKey) === cached &&
          cached.value === index &&
          !cached.hookTurns?.has(promptId) &&
          cacheAdditionFitsClassBudget(cached, byteSize, current)
        ) {
          cached.hookTurns ??= new Map();
          cached.hookTurns.set(promptId, turn);
          cached.byteSize = (cached.byteSize ?? 0) + byteSize;
        }
      }
    }
    const entries = turn.executions;
    if (start > entries.length) throw new InvalidSessionTranscriptCursorError();
    const executions = entries.slice(start, start + limit);
    return {
      ...base,
      totalExecutions: entries.length,
      ...structuredClone({ executions, summary: turn.summary }),
      ...(start + executions.length < entries.length
        ? { nextStart: start + executions.length }
        : {}),
      coverage: turn.coverage,
    };
  }

  // 【補足】セッション再開（resume）用に、トランスクリプトから API 履歴・トークン数・ターン状態・
  // ファイル履歴・goal などのランタイム状態（SessionRestoreProjection）と再生ページを復元する。
  // Managed ログなら readManagedRestoreProjection() に委譲する。sessionService.ts の
  // readRestoreProjection() や acp-integration/acpAgent.ts から呼ばれる。
  async readRestoreProjection(
    sessionId: string,
    options: SelectiveSessionRestoreOptions,
    readOptions: RestoreProjectionReadOptions = {},
  ): Promise<SessionRestoreProjection | undefined> {
    const filePath = this.getSessionFilePath(sessionId);
    validateRestoreReplaySelection(options.replay);
    addDaemonRequestAttribute(
      'qwen-code.daemon.session_restore.replay_mode',
      options.replay.kind,
    );
    addDaemonRequestAttribute(
      'qwen-code.daemon.session_restore.index_cache_state',
      'fresh',
    );
    let stats: fs.Stats;
    try {
      stats = await fsp.stat(filePath);
    } catch (error) {
      if (isFileMissingError(error)) {
        throw new SessionTranscriptSnapshotUnavailableError(sessionId);
      }
      throw error;
    }
    const fileIdentity = fileIdentityFromStats(stats);
    const lastUpdated = new Date(stats.mtimeMs).toISOString();
    let index: TranscriptIndex;
    const indexStartedAt = performance.now();
    try {
      index = await buildIndex({
        filePath,
        fileIdentity,
        snapshotSize: stats.size,
        lastUpdated,
      });
    } catch (error) {
      if (error instanceof EmptySessionTranscriptError) {
        if (
          await hasSnapshotSignature(
            filePath,
            fileIdentity,
            stats.size,
            lastUpdated,
          )
        ) {
          return undefined;
        }
      }
      throw error;
    } finally {
      recordRestoreStage('transcript_index', indexStartedAt);
    }
    recordRestoreIndexAttributes(index);
    if (indexHasManagedHeader(index)) {
      return this.readManagedRestoreProjection(
        sessionId,
        index,
        options,
        readOptions,
      );
    }
    const selectionStartedAt = performance.now();
    let replaySelection: ReturnType<typeof selectRestoreReplayUuids>;
    try {
      replaySelection = selectRestoreReplayUuids(
        index,
        sessionId,
        options.replay,
      );
    } finally {
      recordRestoreStage('resume_state_select', selectionStartedAt);
    }
    const replaySet = new Set(replaySelection?.uuids ?? []);
    const modelSet = new Set<string>();
    let compressionPosition = -1;
    for (let position = 0; position < index.runtimeUuids.length; position++) {
      const entry = index.byUuid.get(index.runtimeUuids[position]!);
      if (entry?.apiHistoryCompressionCandidate) {
        compressionPosition = position;
      }
    }
    for (let position = 0; position < index.runtimeUuids.length; position++) {
      const uuid = index.runtimeUuids[position]!;
      const entry = index.byUuid.get(uuid);
      if (
        position === compressionPosition ||
        ((entry?.type !== 'system' ||
          entry?.subtype === 'memory_catalog_snapshot' ||
          entry?.subtype === 'permission_context_snapshot' ||
          entry?.subtype === 'goal_turn_end' ||
          entry?.subtype === 'slash_command') &&
          (compressionPosition < 0 || position > compressionPosition))
      ) {
        modelSet.add(uuid);
      }
    }
    addDaemonRequestAttribute(
      'qwen-code.daemon.session_restore.compression_selected',
      compressionPosition >= 0,
    );
    addDaemonRequestAttribute(
      'qwen-code.daemon.session_restore.legacy_full_model_history',
      compressionPosition < 0,
    );

    const tokenUuid = lastUuidMatching(
      index,
      (entry) => entry.resumeTokenCountsCandidate,
    );
    const attributionUuid = lastUuidMatching(
      index,
      (entry) => entry.attributionSnapshotCandidate,
    );
    const parentSessionUuid = lastUuidMatching(
      index,
      (entry) => entry.type === 'system' && entry.subtype === 'parent_session',
    );
    const sessionSourceUuid = lastUuidMatching(
      index,
      (entry) => entry.type === 'system' && entry.subtype === 'session_source',
    );
    const sessionModelUuids = index.runtimeUuids.filter((uuid) => {
      const entry = index.byUuid.get(uuid);
      return entry?.type === 'system' && entry.subtype === 'session_model';
    });
    const sessionModelSet = new Set(sessionModelUuids);
    const sessionApprovalModeUuids = index.runtimeUuids.filter((uuid) => {
      const entry = index.byUuid.get(uuid);
      return (
        entry?.type === 'system' && entry.subtype === 'session_approval_mode'
      );
    });
    const sessionApprovalModeSet = new Set(sessionApprovalModeUuids);
    const sessionWorkflowModeUuids = index.runtimeUuids.filter((uuid) => {
      const entry = index.byUuid.get(uuid);
      return (
        entry?.type === 'system' && entry.subtype === 'session_workflow_mode'
      );
    });
    const sessionWorkflowModeSet = new Set(sessionWorkflowModeUuids);
    // The legacy-model fallback reads the last assistant record's `model`.
    // Without an explicit selection it is only dispatched when it happens to
    // land in the replay/model read sets, so on a resume whose tail is a
    // chat_compression candidate the record is excluded and the fallback
    // silently never fires.
    // レガシーモデルのフォールバックは最後の assistant レコードの `model` を読む。
    // 明示的に選択しないと、そのレコードがたまたま replay/model の読み取り集合に入ったときにしか
    // 処理されないため、末尾が chat_compression 候補であるセッションの再開ではそのレコードが
    // 除外され、フォールバックが黙って一度も発火しない。
    const lastAssistantUuid = lastUuidMatching(
      index,
      (entry) => entry.type === 'assistant',
    );
    const uiTelemetrySet = new Set(
      index.runtimeUuids.filter(
        (uuid) => index.byUuid.get(uuid)?.uiTelemetryCandidate === true,
      ),
    );
    const fileHistorySet = new Set(
      index.runtimeUuids.filter((uuid) => {
        const entry = index.byUuid.get(uuid);
        return (
          entry?.type === 'system' && entry.subtype === 'file_history_snapshot'
        );
      }),
    );
    const goalSet = new Set(
      index.runtimeUuids.filter(
        (uuid) => index.byUuid.get(uuid)?.goalRecoveryCandidate === true,
      ),
    );
    const replayGoalSet = new Set(
      replaySelection
        ? replaySelection.index.replayUuids.filter(
            (uuid) => index.byUuid.get(uuid)?.goalRecoveryCandidate === true,
          )
        : [],
    );
    const sourcesUuid = index.physicalRecords.findLast(
      (record) =>
        record.type === 'system' &&
        record.subtype === 'session_sources_snapshot',
    )?.uuid;
    const sourceRecords: ChatRecord[] = [];
    const artifactUuids = selectArtifactUuids(index);
    const artifactSet = new Set(artifactUuids);
    const metadataSet = new Set(
      [
        parentSessionUuid,
        sessionSourceUuid,
        ...sessionModelUuids,
        ...sessionApprovalModeUuids,
        ...sessionWorkflowModeUuids,
        lastAssistantUuid,
      ].filter((uuid): uuid is string => uuid !== undefined),
    );
    const apiHistory = new SessionApiHistoryAccumulator();
    const resumeTokenCounts = new ResumeTokenCountsAccumulator();
    const turnState = new SessionTurnStateAccumulator(sessionId);
    for (const uuid of index.runtimeUuids) {
      const hint = index.byUuid.get(uuid)?.turnHint;
      if (hint) turnState.addHint(hint);
    }
    const uiTelemetryEvents: UiEvent[] = [];
    const fileHistory = new SessionFileHistoryAccumulator();
    const artifacts = new SessionArtifactSnapshotAccumulator(sessionId);
    const goalRecords: GoalRecoveryRecord[] = [];
    const goalStatePayloads = new Map<
      string,
      GoalStateRecordPayloadV2 | undefined
    >();
    const replayRecordsByUuid = new Map<string, ChatRecord>();
    let attributionSnapshot: AttributionSnapshot | undefined;
    let parentSessionId: string | undefined;
    let sourceType: string | undefined;
    let sourceId: string | undefined;
    let sessionModel: SessionModelRecordPayload | undefined;
    let sessionApprovalMode: SessionApprovalModeRecordPayload | undefined;
    let sessionWorkflowMode: SessionWorkflowModeRecordPayload | undefined;
    let lastAssistantModel: string | undefined;
    let firstRecordSeen = false;
    const deferredPreReadRecords = new Map<string, ChatRecord>();
    const dispatchRecord = (record: ChatRecord): void => {
      if (modelSet.has(record.uuid)) apiHistory.add(record);
      if (record.uuid === tokenUuid) resumeTokenCounts.add(record);
      if (uiTelemetrySet.has(record.uuid)) {
        const uiEvent = (
          record.systemPayload as UiTelemetryRecordPayload | undefined
        )?.uiEvent;
        if (uiEvent && !isLifecycleUiTelemetryEvent(uiEvent)) {
          uiTelemetryEvents.push(uiEvent as UiEvent);
        }
      }
      if (record.uuid === attributionUuid) {
        const snapshot = (
          record.systemPayload as AttributionSnapshotPayload | undefined
        )?.snapshot;
        if (snapshot && typeof snapshot === 'object') {
          attributionSnapshot = snapshot;
        }
      }
      if (record.uuid === parentSessionUuid) {
        parentSessionId = (
          record.systemPayload as ParentSessionRecordPayload | undefined
        )?.parentSessionId;
      } else if (record.uuid === sessionSourceUuid) {
        const payload = record.systemPayload as
          | SessionSourceRecordPayload
          | undefined;
        sourceType = payload?.sourceType;
        sourceId = payload?.sourceId;
      } else if (sessionModelSet.has(record.uuid)) {
        if (isValidSessionModelPayload(record.systemPayload)) {
          sessionModel = record.systemPayload;
        }
      } else if (sessionWorkflowModeSet.has(record.uuid)) {
        if (isValidSessionWorkflowModePayload(record.systemPayload)) {
          sessionWorkflowMode = { enabled: record.systemPayload.enabled };
        }
      } else if (sessionApprovalModeSet.has(record.uuid)) {
        if (isValidSessionApprovalModePayload(record.systemPayload)) {
          sessionApprovalMode = normalizeSessionApprovalModePayload(
            record.systemPayload,
          );
        }
      }
      if (
        record.type === 'assistant' &&
        typeof record.model === 'string' &&
        record.model.trim()
      ) {
        lastAssistantModel = record.model;
      }
      if (fileHistorySet.has(record.uuid)) {
        try {
          fileHistory.add(record);
        } catch (error) {
          debugLogger.warn(
            `restore projection: skipping malformed file_history_snapshot: ${error}`,
          );
        }
      }
      if (record.uuid === sourcesUuid) sourceRecords.push(record);
      if (artifactSet.has(record.uuid)) artifacts.add(record);
      if (replaySet.has(record.uuid)) {
        replayRecordsByUuid.set(record.uuid, record);
      }
    };
    const preReadUuids = Array.from(
      new Set([
        index.firstRecordUuid,
        ...index.runtimeUuids.filter((uuid) => goalSet.has(uuid)),
      ]),
    );
    const selectedReadsStartedAt = performance.now();
    const selectedReadSet = new Set(preReadUuids);
    let goalRecovery: { selectedGoalRecovery: GoalRecoverySelection };
    try {
      goalRecovery = await withAggregatedRecordReadContext(
        index,
        async (readContext) => {
          await forEachAggregatedRecord(
            index,
            preReadUuids,
            async (record) => {
              if (record.uuid === index.firstRecordUuid) {
                if (
                  readOptions.validateFirstRecord &&
                  !(await readOptions.validateFirstRecord(record))
                ) {
                  throw new SessionTranscriptSnapshotUnavailableError(
                    sessionId,
                  );
                }
                firstRecordSeen = true;
              }
              if (goalSet.has(record.uuid)) {
                const normalized = normalizeGoalRecoveryRecord(record);
                if (normalized) {
                  goalRecords.push(normalized);
                  if (record.subtype === 'goal_state') {
                    goalStatePayloads.set(
                      record.uuid,
                      parseGoalStateRecordPayloadV2(normalized.systemPayload),
                    );
                  }
                }
              }
              if (replaySet.has(record.uuid)) {
                replayRecordsByUuid.set(record.uuid, record);
              }
              const needsDeferredDispatch =
                modelSet.has(record.uuid) ||
                record.uuid === tokenUuid ||
                record.uuid === attributionUuid ||
                metadataSet.has(record.uuid) ||
                uiTelemetrySet.has(record.uuid) ||
                fileHistorySet.has(record.uuid) ||
                artifactSet.has(record.uuid) ||
                record.uuid === sourcesUuid;
              if (needsDeferredDispatch) {
                if (
                  record.uuid === index.firstRecordUuid &&
                  artifactSet.has(record.uuid)
                ) {
                  artifacts.add(record);
                } else {
                  deferredPreReadRecords.set(record.uuid, record);
                }
              }
            },
            readContext,
          );
          if (!firstRecordSeen) {
            throw new SessionTranscriptSnapshotUnavailableError(sessionId);
          }

          const selectedGoalRecovery =
            selectGoalRecoveryFromRecords(goalRecords);
          const selectedRuntimeUuids = index.runtimeUuids.filter(
            (uuid) =>
              modelSet.has(uuid) ||
              uuid === tokenUuid ||
              uuid === attributionUuid ||
              metadataSet.has(uuid) ||
              uiTelemetrySet.has(uuid) ||
              fileHistorySet.has(uuid) ||
              replaySet.has(uuid),
          );
          const preReadSet = new Set(preReadUuids);
          readContext.preloadedRecords = deferredPreReadRecords;
          const remainingUuids = Array.from(
            new Set([
              ...selectedRuntimeUuids,
              ...artifactUuids,
              ...(sourcesUuid ? [sourcesUuid] : []),
            ]),
          ).filter(
            (uuid) => !preReadSet.has(uuid) || deferredPreReadRecords.has(uuid),
          );
          for (const uuid of remainingUuids) selectedReadSet.add(uuid);
          await forEachAggregatedRecord(
            index,
            remainingUuids,
            dispatchRecord,
            readContext,
          );

          return { selectedGoalRecovery };
        },
      );
    } finally {
      recordRestoreStage('selected_record_read', selectedReadsStartedAt);
    }
    recordRestoreSelectionAttributes(index, selectedReadSet, replaySet);

    let persistedTitle: ReturnType<typeof readSessionTitleInfoFromFileSync>;
    try {
      persistedTitle = readSessionTitleInfoFromFileSync(index.filePath);
    } catch (error) {
      if (isFileMissingError(error)) {
        throw new SessionTranscriptSnapshotUnavailableError(sessionId);
      }
      throw error;
    }
    const customTitle = persistedTitle.title;
    const titleSource = persistedTitle.source;

    const turnStateValue = turnState.finish();
    const replayRecords = replaySelection
      ? replaySelection.uuids
          .map((uuid) => replayRecordsByUuid.get(uuid))
          .filter((record): record is ChatRecord => record !== undefined)
      : [];
    const replayGoalRecords = replaySelection
      ? goalRecords.filter((record) => replayGoalSet.has(record.uuid))
      : [];
    const replayGoalRecoverySourceUuid = replaySelection
      ? selectGoalRecoveryFromRecords(replayGoalRecords).sourceUuid
      : goalRecovery.selectedGoalRecovery.sourceUuid;
    let replay: SessionRestoreReplayPage | undefined;
    if (replaySelection) {
      const goalStatePosition =
        replaySelection.index.goalStatePositions.findLast(
          (position) => position < replaySelection.nextPosition,
        );
      const goalStateUuid =
        goalStatePosition === undefined
          ? undefined
          : replaySelection.index.replayUuids[goalStatePosition];
      const goalState = goalStateUuid
        ? goalStatePayloads.get(goalStateUuid)
        : undefined;
      const replayBranchPoints = branchPointsForRecords(index, replayRecords);
      replay = {
        records: replayRecords,
        gaps: index.gaps,
        hasMore: replaySelection.hasMore,
        ...(replaySelection.hasMore && replayRecords[0]
          ? { anchorRecordId: replayRecords[0].uuid }
          : {}),
        ...(replayBranchPoints
          ? { branchPointsByAssistantUuid: replayBranchPoints }
          : {}),
        ...(replayGoalRecoverySourceUuid &&
        !replaySet.has(replayGoalRecoverySourceUuid)
          ? { goalBootstrapRecords: replayGoalRecords }
          : {}),
        ...(replayGoalRecoverySourceUuid
          ? { goalRecoverySourceUuid: replayGoalRecoverySourceUuid }
          : {}),
        ...(goalState
          ? {
              replay: {
                goalState: goalState.snapshot,
                goalCause: goalState.cause,
              },
            }
          : {}),
      };
    }

    const restoredTokenCounts = resumeTokenCounts.finish();
    const restoredFileHistory = fileHistory.finish();
    const artifactSnapshot = artifacts.finish();
    const completedToolCallIds = apiHistory.getCompletedToolCallIds();
    const runtime: SessionRuntimeResumeState = {
      apiHistory: apiHistory.finish(),
      ...(completedToolCallIds.length > 0 ? { completedToolCallIds } : {}),
      ...(restoredTokenCounts
        ? { resumeTokenCounts: restoredTokenCounts }
        : {}),
      uiTelemetryEvents,
      ...(attributionSnapshot ? { attributionSnapshot } : {}),
      ...(index.gaps.length > 0 ? { historyGaps: index.gaps } : {}),
      recording: {
        lastCompletedUuid: index.leafUuid,
        turnParentUuids: turnStateValue.turnParentUuids,
        turnPromptIds: turnStateValue.turnPromptIds,
        turnDaemonPromptIds: turnStateValue.turnDaemonPromptIds,
        ...(customTitle !== undefined ? { customTitle } : {}),
        ...(titleSource !== undefined ? { titleSource } : {}),
        ...(parentSessionId !== undefined ? { parentSessionId } : {}),
        ...(sourceType !== undefined ? { sourceType } : {}),
        ...(sourceId !== undefined ? { sourceId } : {}),
        ...(sessionModel !== undefined ? { sessionModel } : {}),
        ...(sessionApprovalMode !== undefined ? { sessionApprovalMode } : {}),
        ...(sessionWorkflowMode !== undefined ? { sessionWorkflowMode } : {}),
        ...(lastAssistantModel !== undefined ? { lastAssistantModel } : {}),
        ...(index.executionEngine.status === 'verified' &&
        index.executionEngine.recorded
          ? { executionEngine: index.executionEngine.engine }
          : {}),
      },
      ...(restoredFileHistory
        ? { fileHistorySnapshots: restoredFileHistory }
        : {}),
      ...(index.sourceReadComplete
        ? restoreSessionSources(sourceRecords, sessionId)
        : { sourcesUnavailable: true as const }),
      ...(artifactSnapshot ? { artifactSnapshot } : {}),
      ...(artifacts.warningList().length > 0
        ? { artifactJournalWarnings: artifacts.warningList() }
        : {}),
      sourceReadComplete: index.sourceReadComplete,
      goalRecords,
      ...(goalRecovery.selectedGoalRecovery.sourceUuid
        ? {
            goalRecoverySourceUuid:
              goalRecovery.selectedGoalRecovery.sourceUuid,
          }
        : {}),
      initialTurn: turnStateValue.initialTurn,
      backgroundNotificationTaskIds:
        turnStateValue.backgroundNotificationTaskIds,
    };

    await assertIndexSnapshotUnchanged(index, sessionId);
    offerFreshIndexToCache(index);
    return {
      sessionId,
      filePath,
      startTime: index.restoreStartTime,
      lastUpdated: index.lastUpdated,
      runtime,
      executionEngine: index.executionEngine,
      ...(replay ? { replay } : {}),
    };
  }

  /**
   * Restores a Managed session from its committed events.
   *
   * The index locates physical records by byte offset, but a Managed log keeps
   * the conversation in resource bodies the index cannot see, so selecting uuids
   * from it would restore the wrapper records. The projected records are the
   * whole history, so the accumulators run over them directly.
   *
   * Record shapes the sink does not admit, such as artifacts, the parent
   * session and the session model, cannot appear in a Managed log at all, so
   * they are absent here by construction.
   *
   * 日本語
   * Managed セッションをコミット済みイベントから復元する。
   *
   * 索引は物理レコードをバイトオフセットで特定するが、Managed ログは会話を索引から見えない
   * リソース本体に保持しているため、索引から uuid を選ぶとラッパーレコードを復元してしまう。
   * 投影されたレコードが履歴全体なので、各 Accumulator をそれに直接適用する。
   *
   * シンクが受け入れないレコード形（アーティファクト、親セッション、セッションモデルなど）は
   * そもそも Managed ログに現れないので、ここでは構造上存在しない。
   * 【補足】実際の組み立ては buildManagedSessionRestoreProjection() が行う。
   */
  private async readManagedRestoreProjection(
    sessionId: string,
    index: TranscriptIndex,
    options: SelectiveSessionRestoreOptions,
    readOptions: RestoreProjectionReadOptions,
  ): Promise<SessionRestoreProjection> {
    const records = await this.readManagedRecords(
      sessionId,
      index,
      readOptions,
      options.replay.kind === 'all' ? getMaxAllReplayBytes() : undefined,
    );
    assertManagedAllReplayBudget(
      records,
      sessionId,
      index.snapshotSize,
      options.replay,
    );
    // Read from the whole log: a session whose title the session list no
    // longer finds in its windows must not restore, and then re-anchor, an
    // older one. Read from managedProjectionTitles first so a budget refusal
    // that deleted the decoded bodies from managedProjections still preserves
    // customTitle/titleSource.
    // ログ全体から読む: セッション一覧の窓（window）ではもうタイトルが見つからないセッションが、
    // 古いタイトルを復元して再アンカーしてはならない。managedProjectionTitles から先に読むことで、
    // 予算超過による拒否で managedProjections からデコード済み本体が削除されていても
    // customTitle/titleSource を保てる。
    const persistedTitle =
      managedProjectionTitles.get(index) ??
      managedProjections.get(index)?.titleInfo ??
      {};
    const projection = buildManagedSessionRestoreProjection({
      sessionId,
      records,
      replay: options.replay,
      filePath: index.filePath,
      startTime: index.restoreStartTime,
      lastUpdated: index.lastUpdated,
      executionEngine: index.executionEngine,
      fallbackLastCompletedUuid: index.leafUuid,
      ...(persistedTitle.title !== undefined
        ? { customTitle: persistedTitle.title }
        : {}),
      ...(persistedTitle.source !== undefined
        ? { titleSource: persistedTitle.source }
        : {}),
    });
    await assertIndexSnapshotUnchanged(index, sessionId);
    offerFreshIndexToCache(index);
    return projection;
  }

  /** The live counterpart, which carries the replay page only. （ライブ版の対応メソッド。再生ページだけを運ぶ） */
  private async readManagedLiveRestoreProjection(
    sessionId: string,
    index: TranscriptIndex,
    options: SelectiveSessionRestoreOptions,
    readOptions: RestoreProjectionReadOptions,
  ): Promise<SessionLiveRestoreProjection> {
    const records = await this.readManagedRecords(
      sessionId,
      index,
      readOptions,
      options.replay.kind === 'all' ? getMaxAllReplayBytes() : undefined,
    );
    assertManagedAllReplayBudget(
      records,
      sessionId,
      index.snapshotSize,
      options.replay,
    );
    const replay = managedReplayPage(records, options.replay);
    await assertIndexSnapshotUnchanged(index, sessionId);
    offerFreshIndexToCache(index);
    return {
      sessionId,
      startTime: index.restoreStartTime,
      lastUpdated: index.lastUpdated,
      ...(replay ? { replay } : {}),
    };
  }

  private async readManagedRecords(
    sessionId: string,
    index: TranscriptIndex,
    readOptions: RestoreProjectionReadOptions,
    maxBodyBytes?: number,
  ): Promise<ChatRecord[]> {
    // Timed as the same stage the index-based path uses for its record reads:
    // for a Managed log the projection is that read, and leaving it untimed
    // would blank out the daemon's restore timings for these sessions.
    // 索引ベースの経路がレコード読み取りに使うのと同じステージとして計測する: Managed ログでは
    // 投影がその読み取りに当たり、計測しないとこれらのセッションの daemon の復元タイミングが
    // 空になってしまう。
    // 【補足】finally の recordRestoreStage('selected_record_read', ...) で計測値を記録する。
    const startedAt = performance.now();
    try {
      readOptions.signal?.throwIfAborted();
      // The first physical record proves which project the session belongs to.
      // Projecting without that gate would restore another project's session.
      // 最初の物理レコードが、セッションがどのプロジェクトに属するかを証明する。
      // このゲートなしに投影すると、別プロジェクトのセッションを復元してしまう。
      let firstRecordSeen = false;
      await forEachAggregatedRecord(
        index,
        [index.firstRecordUuid],
        async (record) => {
          if (record.uuid !== index.firstRecordUuid) return;
          if (
            readOptions.validateFirstRecord &&
            !(await readOptions.validateFirstRecord(record))
          ) {
            throw new SessionTranscriptSnapshotUnavailableError(sessionId);
          }
          firstRecordSeen = true;
        },
      );
      readOptions.signal?.throwIfAborted();
      if (!firstRecordSeen) {
        throw new SessionTranscriptSnapshotUnavailableError(sessionId);
      }
      // Keyed by the index, which the cache already invalidates by file
      // identity and snapshot size: paging a session would otherwise reproject
      // the whole log on every request. The gate above stays outside the cache
      // because it authorises this caller, not the projection.
      // 索引をキーにする（キャッシュは既にファイル同一性とスナップショットサイズで索引を
      // 無効化している）: そうしないとセッションをページングするたびにログ全体を再投影してしまう。
      // 上のゲートは投影ではなくこの呼び出し元を認可するものなので、キャッシュの外に置いたまま。
      let projection = managedProjections.get(index);
      if (projection !== undefined) {
        assertManagedProjectedBodyBudget(
          projection.records,
          sessionId,
          index.snapshotSize,
          maxBodyBytes,
        );
      } else {
        try {
          projection = await readManagedSessionRecordsAndTitle({
            transcriptPath: index.filePath,
            runtimeBaseDir: this.storage.getRuntimeBaseDir(),
            sessionKey: localManagedSessionKey(
              this.storage.getProjectRoot(),
              sessionId,
            ),
            // The index froze a byte length, so the projection answers from
            // the same prefix rather than from records appended since.
            // 索引はバイト長を固定しているので、投影もその後に追記されたレコードではなく
            // 同じプレフィックス（先頭部分）から応答する。
            maxBytes: index.snapshotSize,
            ...(maxBodyBytes !== undefined ? { maxBodyBytes } : {}),
            ...(readOptions.signal !== undefined
              ? { signal: readOptions.signal }
              : {}),
          });
        } catch (error) {
          if (readOptions.signal?.aborted) throw readOptions.signal.reason;
          if (error instanceof ManagedSessionProjectionLimitError) {
            throw new SessionTranscriptTooLargeError(
              sessionId,
              index.snapshotSize,
              error.maxBytes,
              {
                dimension: 'replay',
                measuredBytes: error.measuredBytes,
              },
            );
          }
          // A missing or corrupt body is the same class of failure as a
          // snapshot that can no longer be served: the page contract maps
          // that to 409, not an untyped 500 from JSON.parse(null).
          // 本体の欠落や破損は、もう提供できないスナップショットと同じ種類の失敗である:
          // ページの契約ではそれを 409 に対応させる。JSON.parse(null) 由来の型なし 500 にはしない。
          if (error instanceof ManagedSessionRecordError) {
            throw new SessionTranscriptSnapshotUnavailableError(sessionId);
          }
          throw error;
        }
        managedProjectionTitles.set(index, projection.titleInfo);
        // The projection holds every decoded message body, while the cache
        // accounts only the physical hints. Retain it only while the index is
        // cache-resident and the bodies fit the entry's budget class; else
        // the bodies would outlive the request off-budget. A non-resident
        // index dies with the request, so retaining against it is
        // request-scoped and safe.
        // 投影はデコード済みのメッセージ本体をすべて持つが、キャッシュが計上するのは物理的な
        // ヒント情報だけである。そこで、索引がキャッシュに常駐しており、かつ本体がそのエントリの
        // 予算クラスに収まる間だけ保持する。そうしないと本体が予算外でリクエストより長生きする。
        // 常駐していない索引はリクエストと共に破棄されるので、それに紐づけた保持は
        // リクエスト限りで安全。
        // 【補足】managedProjections は索引をキーにした WeakMap なので、索引が GC されれば
        // 投影も一緒に解放される。
        const projectionCacheKey = makeCacheKey(
          index.filePath,
          index.fileIdentity,
          index.snapshotSize,
          index.lastUpdated,
        );
        const cachedEntry = indexCache.get(projectionCacheKey);
        if (cachedEntry?.value !== index) {
          managedProjections.set(index, projection);
        } else if (!managedProjections.has(index)) {
          // A concurrent page may have decoded and retained the projection
          // while this read was decoding; it is already accounted then.
          // The index may be a frozen prefix of a changed file: reclaim
          // compares candidates against a fresh stat of the live file, so
          // an in-place truncation under the decode cannot make the
          // current full index look like a historical prefix.
          // この読み取りがデコードしている間に、並行するページが投影をデコード・保持している
          // 可能性がある。その場合は既に計上済み。索引は変更されたファイルの固定プレフィックスで
          // あり得る: 回収（reclaim）は候補を現在のファイルの新しい stat と比較するので、デコード中に
          // その場で切り詰め（truncation）が起きても、現在の完全な索引が過去のプレフィックスに
          // 見えてしまうことはない。
          const current = await frozenReclaimContext(index.filePath);
          // The stat yielded; re-check slot ownership and concurrent
          // retention before accounting. Set first, then let the shared
          // admission helper account or drop (it deletes from the WeakMap
          // when the bodies do not fit); the has() re-check keeps the
          // helper's unconditional byte add from double-counting an
          // already-accounted projection.
          // stat の await で処理が譲られた（yield）ので、計上の前に枠の所有権と並行保持を
          // 再確認する。先に set し、その後で共有の受け入れヘルパーに計上するか破棄するかを
          // 任せる（本体が収まらなければヘルパーが WeakMap から削除する）。has() の再確認により、
          // ヘルパーが無条件に行うバイト加算で、計上済みの投影を二重計上しないようにする。
          if (!managedProjections.has(index)) {
            if (
              indexCache.get(projectionCacheKey) === cachedEntry &&
              cachedEntry.value === index
            ) {
              managedProjections.set(index, projection);
              accountManagedProjection(index, cachedEntry, current);
            } else {
              // The slot was re-owned under the stat: keep the projection
              // request-scoped, off the cache budget.
              // stat 待ちの間に枠の所有者が変わった: 投影はキャッシュ予算外の
              // リクエスト限りのものとして保持する。
              managedProjections.set(index, projection);
            }
          }
        }
      }
      return [...projection.records];
    } finally {
      recordRestoreStage('selected_record_read', startedAt);
    }
  }

  // 【補足】readRestoreProjection() の軽量版で、稼働中（ライブ）のセッションに対して再生ページと
  // 開始/更新時刻だけを返す（ランタイム状態は復元しない）。sessionService.ts の
  // readLiveRestoreProjection() 経由で acp-integration/acpAgent.ts から呼ばれる。
  async readLiveRestoreProjection(
    sessionId: string,
    options: SelectiveSessionRestoreOptions,
    readOptions: RestoreProjectionReadOptions = {},
  ): Promise<SessionLiveRestoreProjection | undefined> {
    const filePath = this.getSessionFilePath(sessionId);
    validateRestoreReplaySelection(options.replay);
    addDaemonRequestAttribute(
      'qwen-code.daemon.session_restore.replay_mode',
      options.replay.kind,
    );
    let stats: fs.Stats;
    try {
      stats = await fsp.stat(filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
    let index: TranscriptIndex;
    const fileIdentity = fileIdentityFromStats(stats);
    const lastUpdated = new Date(stats.mtimeMs).toISOString();
    const indexStartedAt = performance.now();
    try {
      index = await getCachedIndex({
        filePath,
        fileIdentity,
        snapshotSize: stats.size,
        lastUpdated,
        onCacheState: (state) =>
          addDaemonRequestAttribute(
            'qwen-code.daemon.session_restore.index_cache_state',
            state,
          ),
      });
    } catch (error) {
      if (error instanceof EmptySessionTranscriptError) {
        if (
          await hasSnapshotSignature(
            filePath,
            fileIdentity,
            stats.size,
            lastUpdated,
          )
        ) {
          return undefined;
        }
      }
      throw error;
    } finally {
      recordRestoreStage('transcript_index', indexStartedAt);
    }
    recordRestoreIndexAttributes(index);
    if (indexHasManagedHeader(index)) {
      return this.readManagedLiveRestoreProjection(
        sessionId,
        index,
        options,
        readOptions,
      );
    }
    const selectionStartedAt = performance.now();
    const replaySelection = selectRestoreReplayUuids(
      index,
      sessionId,
      options.replay,
    );
    const replaySet = new Set(replaySelection?.uuids ?? []);
    const goalSet = new Set(
      replaySelection
        ? replaySelection.index.replayUuids.filter(
            (uuid) => index.byUuid.get(uuid)?.goalRecoveryCandidate === true,
          )
        : [],
    );
    const goalStatePosition = replaySelection
      ? replaySelection.index.goalStatePositions.findLast(
          (position) => position < replaySelection.nextPosition,
        )
      : undefined;
    const goalStateUuid =
      goalStatePosition === undefined || !replaySelection
        ? undefined
        : replaySelection.index.replayUuids[goalStatePosition];
    const goalStateSet = new Set(goalStateUuid ? [goalStateUuid] : []);
    const sourcesUuid = index.physicalRecords.findLast(
      (record) =>
        record.type === 'system' &&
        record.subtype === 'session_sources_snapshot',
    )?.uuid;
    const sourceRecords: ChatRecord[] = [];
    const artifactUuids = selectArtifactUuids(index);
    const artifactSet = new Set(artifactUuids);
    const selectedRuntimeUuids = index.runtimeUuids.filter(
      (uuid) =>
        replaySet.has(uuid) || goalStateSet.has(uuid) || goalSet.has(uuid),
    );
    if (!selectedRuntimeUuids.includes(index.firstRecordUuid)) {
      selectedRuntimeUuids.unshift(index.firstRecordUuid);
    }
    const replayRecords: ChatRecord[] = [];
    const goalRecords: GoalRecoveryRecord[] = [];
    const goalStatePayloads = new Map<
      string,
      GoalStateRecordPayloadV2 | undefined
    >();
    const artifacts = new SessionArtifactSnapshotAccumulator(sessionId);

    recordRestoreStage('resume_state_select', selectionStartedAt);
    const selectedReadSet = new Set([
      ...selectedRuntimeUuids,
      ...artifactUuids,
      ...(sourcesUuid ? [sourcesUuid] : []),
    ]);
    const selectedReadsStartedAt = performance.now();
    try {
      await forEachAggregatedRecord(
        index,
        [...selectedReadSet],
        async (record) => {
          if (
            record.uuid === index.firstRecordUuid &&
            readOptions.validateFirstRecord &&
            !(await readOptions.validateFirstRecord(record))
          ) {
            throw new SessionTranscriptSnapshotUnavailableError(sessionId);
          }
          if (replaySet.has(record.uuid)) replayRecords.push(record);
          if (goalStateSet.has(record.uuid)) {
            goalStatePayloads.set(
              record.uuid,
              parseGoalStateRecordPayloadV2(record.systemPayload),
            );
          }
          if (goalSet.has(record.uuid)) {
            const normalized = normalizeGoalRecoveryRecord(record);
            if (normalized) goalRecords.push(normalized);
          }
          if (record.uuid === sourcesUuid) sourceRecords.push(record);
          if (artifactSet.has(record.uuid)) artifacts.add(record);
        },
      );
    } finally {
      recordRestoreStage('selected_record_read', selectedReadsStartedAt);
    }
    recordRestoreSelectionAttributes(index, selectedReadSet, replaySet);

    let replay: SessionRestoreReplayPage | undefined;
    if (replaySelection) {
      const goalState = goalStateUuid
        ? goalStatePayloads.get(goalStateUuid)
        : undefined;
      const replayBranchPoints = branchPointsForRecords(index, replayRecords);
      replay = {
        records: replayRecords,
        gaps: index.gaps,
        hasMore: replaySelection.hasMore,
        ...(replaySelection.hasMore && replayRecords[0]
          ? { anchorRecordId: replayRecords[0].uuid }
          : {}),
        ...(replayBranchPoints
          ? { branchPointsByAssistantUuid: replayBranchPoints }
          : {}),
        ...(goalState
          ? {
              replay: {
                goalState: goalState.snapshot,
                goalCause: goalState.cause,
              },
            }
          : {}),
      };
    }
    const artifactSnapshot = artifacts.finish();
    const goalRecovery = selectGoalRecoveryFromRecords(goalRecords);
    const replayGoalRecoverySourceUuid =
      goalRecovery.sourceUuid &&
      replaySelection?.index.replayUuids.includes(goalRecovery.sourceUuid)
        ? goalRecovery.sourceUuid
        : undefined;
    await assertIndexSnapshotUnchanged(index, sessionId);
    return {
      sessionId,
      startTime: index.restoreStartTime,
      lastUpdated: index.lastUpdated,
      ...(replay ? { replay } : {}),
      ...(index.sourceReadComplete
        ? restoreSessionSources(sourceRecords, sessionId)
        : { sourcesUnavailable: true as const }),
      ...(artifactSnapshot ? { artifactSnapshot } : {}),
      ...(goalRecords.length > 0 ? { goalRecords } : {}),
      ...(replayGoalRecoverySourceUuid
        ? { goalRecoverySourceUuid: replayGoalRecoverySourceUuid }
        : {}),
    };
  }

  // 【補足】トランスクリプトを 1 ページ分読み出す主要 API。cursor（続き）、atRecordId/snapshot
  // （ナビゲーションからのジャンプ）、beforeRecordId/direction:'backward'（新しい→古い順）などの
  // 開始方法がある。索引で選んだ uuid のレコード本体を固定オフセットで読み、次ページ用の署名付き
  // カーソルを付けて返す。packages/cli/src/serve/routes/session.ts、session-tool-calls.ts、
  // acp-integration/acpAgent.ts から呼ばれる。
  async readPage(
    sessionId: string,
    options: SessionTranscriptReadPageOptions = {},
  ): Promise<SessionTranscriptRecordPage> {
    const limit = normalizeLimit(options.limit);
    const maxBytes = normalizeMaxBytes(options.maxBytes);
    const cursor =
      options.cursor !== undefined
        ? (this.cursorCodec?.decode(options.cursor) ??
          decodeSessionTranscriptCursor(options.cursor, this.workspaceCwd))
        : undefined;
    const snapshot =
      options.snapshot !== undefined
        ? this.decodeSnapshot(options.snapshot)
        : undefined;
    if (
      cursor &&
      (options.beforeRecordId !== undefined ||
        options.atRecordId !== undefined ||
        options.snapshot !== undefined ||
        options.direction !== undefined)
    ) {
      throw new InvalidSessionTranscriptCursorError();
    }
    if (
      options.atRecordId !== undefined &&
      (options.beforeRecordId !== undefined ||
        options.direction !== undefined ||
        snapshot === undefined)
    ) {
      throw new InvalidSessionTranscriptCursorError();
    }
    if (
      snapshot !== undefined &&
      options.atRecordId === undefined &&
      options.beforeRecordId === undefined
    ) {
      throw new InvalidSessionTranscriptCursorError();
    }
    if (cursor && cursor.sessionId !== sessionId) {
      debugLogger.debug(
        `cursor session mismatch requested=${sessionId} cursor=${cursor.sessionId}`,
      );
      throw new InvalidSessionTranscriptCursorError();
    }
    if (snapshot && snapshot.sessionId !== sessionId) {
      throw new InvalidSessionTranscriptCursorError();
    }

    options.signal?.throwIfAborted();
    const filePath = this.getSessionFilePath(sessionId);
    const stats = await fsp.stat(filePath);
    options.signal?.throwIfAborted();
    const currentIdentity = fileIdentityFromStats(stats);
    const snapshotSize =
      cursor?.snapshotSize ?? snapshot?.snapshotSize ?? stats.size;
    const fileIdentity =
      cursor?.fileIdentity ?? snapshot?.fileIdentity ?? currentIdentity;
    if (
      stats.size < snapshotSize ||
      !sameFileIdentity(currentIdentity, fileIdentity)
    ) {
      debugLogger.warn(
        `snapshot unavailable session=${sessionId} ` +
          `currentSize=${stats.size} cursorSize=${snapshotSize} ` +
          `currentIdentity=${currentIdentity.dev}:${currentIdentity.ino} ` +
          `cursorIdentity=${fileIdentity.dev}:${fileIdentity.ino}`,
      );
      throw new SessionTranscriptSnapshotUnavailableError(sessionId);
    }
    // A cached index is keyed by the frozen mtime, so an equal-size in-place
    // rewrite would otherwise serve new bytes under the old snapshot; the
    // segment uuid check only catches rewrites of the selected records.
    // Same invariant as readTurnIndexSnapshot and hasSnapshotSignature
    // (allowAppend); kept inline to reuse the stats already taken, keep the
    // graded warn, and let a missing file propagate ENOENT rather than fold
    // into a rewrite error (hasSnapshotSignature returns false on ENOENT).
    // Pure appends (size grew) stay readable. A rewrite before the append is
    // not detected: page bodies are read from the live file at the frozen
    // offsets, so rewritten prefix bytes are served under the frozen cursor
    // even with a warm index (frozen-prefix digest validation is deferred;
    // see the design doc's Compatibility and limits section).
    //
    // 日本語
    // キャッシュ済み索引は固定（frozen）された mtime をキーにしているため、同サイズのまま
    // その場で書き換えられると、古いスナップショットのまま新しいバイトを返してしまう。
    // セグメントの uuid チェックが検出できるのは選択されたレコードの書き換えだけである。
    // readTurnIndexSnapshot や hasSnapshotSignature（allowAppend）と同じ不変条件だが、
    // 既に取得済みの stat を再利用し、段階的な warn ログを残し、ファイル欠如時は書き換えエラーに
    // まとめず ENOENT をそのまま伝播させる（hasSnapshotSignature は ENOENT で false を返す）ため、
    // ここにインラインで書いている。純粋な追記（サイズ増加）は引き続き読める。追記より前の
    // 書き換えは検出されない: ページ本体は固定オフセットで現在のファイルから読むので、書き換えられた
    // 先頭部分のバイトは、索引が温まっていても固定カーソルの下で返される（固定プレフィックスの
    // ダイジェスト検証は先送り。設計ドキュメントの Compatibility and limits 節を参照）。
    const frozenLastUpdated = cursor?.lastUpdated ?? snapshot?.lastUpdated;
    if (
      frozenLastUpdated !== undefined &&
      stats.size === snapshotSize &&
      new Date(stats.mtimeMs).toISOString() !== frozenLastUpdated
    ) {
      debugLogger.warn(
        `snapshot unavailable: equal-size rewrite session=${sessionId} ` +
          `frozenUpdated=${frozenLastUpdated} ` +
          `currentUpdated=${new Date(stats.mtimeMs).toISOString()}`,
      );
      throw new SessionTranscriptSnapshotUnavailableError(sessionId);
    }

    const physicalIndex = await getCachedIndex({
      filePath,
      fileIdentity,
      snapshotSize,
      lastUpdated:
        cursor?.lastUpdated ??
        snapshot?.lastUpdated ??
        new Date(stats.mtimeMs).toISOString(),
      signal: options.signal,
    });
    options.signal?.throwIfAborted();
    // The physical lines of a Managed log are the authority's wrapper records,
    // so paging that index would hand a client those envelopes as if they were
    // the conversation. Page the projection instead, the way the restore and
    // turn readers already read it.
    // Managed ログの物理行は authority のラッパーレコードなので、その索引をページングすると
    // そのエンベロープを会話であるかのようにクライアントへ渡してしまう。代わりに、復元（restore）
    // やターンのリーダーが既にそうしているように、投影（projection）をページングする。
    const index = indexHasManagedHeader(physicalIndex)
      ? managedPageIndex(
          physicalIndex,
          await this.readManagedRecords(sessionId, physicalIndex, {
            signal: options.signal,
          }),
        )
      : physicalIndex;
    options.signal?.throwIfAborted();
    const frozenLeafUuid = cursor?.leafUuid ?? snapshot?.leafUuid;
    if (frozenLeafUuid !== undefined && frozenLeafUuid !== index.leafUuid) {
      debugLogger.warn(
        `snapshot unavailable: leaf changed session=${sessionId} ` +
          `cursorLeaf=${frozenLeafUuid} indexLeaf=${index.leafUuid}`,
      );
      throw new SessionTranscriptSnapshotUnavailableError(sessionId);
    }

    const direction =
      cursor?.direction ??
      options.direction ??
      (options.beforeRecordId !== undefined ? 'backward' : 'forward');
    let position =
      cursor?.position ??
      (direction === 'backward' ? index.replayUuids.length : 0);
    if (!cursor && options.beforeRecordId !== undefined) {
      if (options.beforeRecordId.length === 0) {
        throw new InvalidSessionTranscriptCursorError();
      }
      position = index.replayUuids.indexOf(options.beforeRecordId);
      if (position < 0) {
        throw new InvalidSessionTranscriptCursorError();
      }
    }
    if (!cursor && options.atRecordId !== undefined) {
      if (options.atRecordId.length === 0) {
        throw new InvalidSessionTranscriptTurnAnchorError();
      }
      const navigationOrdinal = index.byUuid.get(
        options.atRecordId,
      )?.navigationOrdinal;
      const turn =
        navigationOrdinal === undefined
          ? undefined
          : index.navigationTurns[navigationOrdinal];
      if (!turn || turn.turnId !== options.atRecordId) {
        throw new InvalidSessionTranscriptTurnAnchorError();
      }
      position = turn.replayPosition;
    }
    if (position > index.replayUuids.length) {
      debugLogger.debug(
        `cursor position out of range session=${sessionId} ` +
          `position=${position} replay=${index.replayUuids.length}`,
      );
      throw new InvalidSessionTranscriptCursorError();
    }
    const backwardPage =
      direction === 'backward'
        ? selectBackwardPageUuids(index, sessionId, position, limit, maxBytes)
        : undefined;
    const anchoredPage =
      options.atRecordId !== undefined
        ? selectAnchoredPageUuids(index, sessionId, position, limit, maxBytes)
        : undefined;
    const pageUuids =
      backwardPage?.uuids ??
      anchoredPage?.uuids ??
      selectPageUuids(index, position, limit, maxBytes);
    const pageStartPosition = anchoredPage?.startPosition ?? position;
    const nextPosition =
      backwardPage?.nextPosition ?? pageStartPosition + pageUuids.length;
    const records = await readAggregatedRecords(index, pageUuids);
    const pageBranchPoints = branchPointsForRecords(index, records);
    const backwardGoalState =
      direction === 'backward' || options.atRecordId !== undefined
        ? await readGoalStatePayloadBeforePosition(
            index,
            options.atRecordId !== undefined ? pageStartPosition : nextPosition,
          )
        : undefined;
    const hasMore =
      direction === 'backward'
        ? nextPosition > 0
        : nextPosition < index.replayUuids.length;
    const nextCursorState: SessionTranscriptCursorState | undefined = hasMore
      ? {
          v: SESSION_TRANSCRIPT_CURSOR_VERSION,
          sessionId,
          fileIdentity,
          snapshotSize,
          position: nextPosition,
          ...(direction === 'backward'
            ? { direction: 'backward' as const }
            : {}),
          leafUuid: index.leafUuid,
          startTime: index.startTime,
          lastUpdated: index.lastUpdated,
        }
      : undefined;

    debugLogger.debug(
      `read page session=${sessionId} position=${position} ` +
        `nextPosition=${nextPosition} records=${records.length} ` +
        `hasMore=${hasMore}`,
    );

    return {
      sessionId,
      filePath,
      records,
      gaps: index.gaps,
      hasMore,
      ...(direction === 'backward' ? { direction: 'backward' as const } : {}),
      ...(nextCursorState ? { nextCursorState } : {}),
      ...(backwardGoalState
        ? {
            replay: {
              goalState: backwardGoalState.snapshot,
              goalCause: backwardGoalState.cause,
            },
          }
        : cursor?.replay !== undefined
          ? { replay: cursor.replay }
          : {}),
      startTime: index.startTime,
      lastUpdated: index.lastUpdated,
      ...(pageBranchPoints
        ? { branchPointsByAssistantUuid: pageBranchPoints }
        : {}),
      ...(options.atRecordId !== undefined
        ? {
            targetRecordId: options.atRecordId,
            hasOlder: pageStartPosition > 0,
          }
        : {}),
    };
  }
}

export function resetSessionTranscriptIndexCacheForTest(): void {
  lastUserPromptScopes.clear();
  lastUserPromptUpdates.clear();
  indexCache.clear();
  cursorHmacKeys.clear();
  indexCacheMaxBytesForTest = undefined;
  indexCacheOversizedMaxBytesForTest = undefined;
  maxIndexEstimateBytesForTest = undefined;
  availableHeapBudgetForTest = undefined;
  maxLineBytesForTest = undefined;
  maxAllReplayBytesForTest = undefined;
  expandedPageBytesForTest = undefined;
  cooperativeReadByteBudgetForTest = undefined;
  cooperativeReadTimeBudgetMsForTest = undefined;
  cooperativeYieldHookForTest = undefined;
  selectedLineReadHookForTest = undefined;
  indexBuildCompleteHookForTest = undefined;
  maxConcurrentTranscriptBuildsForTest = undefined;
  indexBuildModeHookForTest = undefined;
  promptTimeScanModeHookForTest = undefined;
  readStreamBytesHookForTest = undefined;
  maxPromptTailRecordsForTest = undefined;
}

export function setSessionTranscriptMaxConcurrentBuildsForTest(
  maxConcurrent: number | undefined,
): void {
  maxConcurrentTranscriptBuildsForTest = maxConcurrent;
}

export function setSessionTranscriptIndexBuildModeHookForTest(
  hook: ((event: TranscriptIndexBuildModeEvent) => void) | undefined,
): void {
  indexBuildModeHookForTest = hook;
}

export function setSessionTranscriptPromptTimeScanModeHookForTest(
  hook: ((event: PromptTimeScanModeEvent) => void) | undefined,
): void {
  promptTimeScanModeHookForTest = hook;
}

export function setSessionTranscriptReadStreamBytesHookForTest(
  hook: ((event: TranscriptReadStreamBytesEvent) => void) | undefined,
): void {
  readStreamBytesHookForTest = hook;
}

export function setSessionTranscriptMaxPromptTailRecordsForTest(
  maxRecords: number | undefined,
): void {
  maxPromptTailRecordsForTest = maxRecords;
}

export function getSessionTranscriptBuildSemaphoreStatsForTest(): {
  active: number;
  queued: number;
} {
  return transcriptBuildSemaphore.stats();
}

export function clearSessionTranscriptIndexCacheEntriesForTest(): void {
  indexCache.clear();
}

export function setSessionTranscriptCooperativeReadBudgetForTest(
  byteBudget: number,
  timeBudgetMs: number,
  onYield?: () => void,
): void {
  cooperativeReadByteBudgetForTest = byteBudget;
  cooperativeReadTimeBudgetMsForTest = timeBudgetMs;
  cooperativeYieldHookForTest = onYield;
}

export function setSessionTranscriptIndexBuildCompleteHookForTest(
  hook: (filePath: string) => void | Promise<void>,
): void {
  indexBuildCompleteHookForTest = hook;
}

export function setSessionTranscriptSelectedLineReadHookForTest(
  hook: (offset: number, length: number) => void | Promise<void>,
): void {
  selectedLineReadHookForTest = hook;
}

export function setSessionTranscriptIndexCacheMaxBytesForTest(
  maxBytes: number,
): void {
  indexCacheMaxBytesForTest = maxBytes;
  pruneCache();
}

export function setSessionTranscriptIndexCacheOversizedMaxBytesForTest(
  maxBytes: number,
): void {
  indexCacheOversizedMaxBytesForTest = maxBytes;
  pruneCache();
}

export function setSessionTranscriptAvailableHeapBudgetForTest(
  maxBytes: number | undefined,
): void {
  availableHeapBudgetForTest = maxBytes;
}

export function setSessionTranscriptMaxIndexEstimateBytesForTest(
  maxBytes: number | undefined,
): void {
  maxIndexEstimateBytesForTest = maxBytes;
}

export function setSessionTranscriptMaxLineBytesForTest(
  maxBytes: number | undefined,
): void {
  maxLineBytesForTest = maxBytes;
}

export function setSessionTranscriptMaxAllReplayBytesForTest(
  maxBytes: number | undefined,
): void {
  maxAllReplayBytesForTest = maxBytes;
}

export function setSessionTranscriptExpandedPageBytesForTest(
  maxBytes: number,
): void {
  expandedPageBytesForTest = maxBytes;
}

export function getSessionTranscriptIndexCacheStatsForTest(): {
  entries: number;
  byteSize: number;
} {
  return {
    entries: indexCache.size,
    byteSize: getIndexCacheBytes(),
  };
}
