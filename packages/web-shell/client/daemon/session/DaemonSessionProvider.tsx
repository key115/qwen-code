/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Web Shell（ブラウザ UI）とローカルのデーモン（qwen serve）との
// 「1 セッション分の接続」を丸ごと管理する React コンテキストプロバイダー（DaemonSessionProvider）。
//   - セッションの作成・復元（restore）・ロード、SSE（Server-Sent Events）購読と再接続、ハートビート
//   - 受信したデーモンイベントを正規化して transcript ストア（会話ログ）へディスパッチ
//   - transcript のページング（過去履歴の遡り読み込み）と live-journal 修復
//   - プロンプト送信/キャンセル、パーミッション応答などのアクション（./actions.ts の
//     createDaemonSessionActions）を子コンポーネントへ提供
//   - useDaemonSession / useDaemonActions / useDaemonTranscriptBlocks などのフックを export
// 主な利用元: client/components/WorkspaceSessionProvider.tsx（App 全体を包む）、
// client/components/SplitView.tsx（分割ペインごとのセッション）、client/App.tsx など。
// 関連ファイル: ./actions.ts, ./mappers.ts, ./session-context.ts, ./types.ts,
// SDK 側の @qwen-code/sdk/daemon（DaemonClient・transcript ストア本体）。

import { createDaemonClient, findDaemonAvailability } from '../availability.js';
import {
  useDaemonAvailability,
  useDaemonAvailabilityController,
} from '../availability-context.js';
import {
  restoreLocalDeletionBlocks,
  removeDeletedMessageBlocks,
} from '../../utils/message-deletion.js';
import {
  createContext,
  type Dispatch,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type SetStateAction,
  useSyncExternalStore,
} from 'react';
import { flushSync } from 'react-dom';
import {
  DAEMON_APPROVAL_MODES,
  DaemonClient,
  DaemonCapabilityMissingError,
  DaemonHttpError,
  DaemonSessionClient,
  DaemonStandaloneCreationOutcomeUnknownError,
  STANDALONE_SESSION_OPTIONS_CAPABILITY,
  UNRECOGNIZED_DIAGNOSTICS_LIMIT,
  createDaemonTranscriptStore,
  estimateDaemonTranscriptBlockBytes,
  extractServerTimestamp,
  isTaskExecutionMode,
  isTrimmedPermissionBlockId,
  isTrimmedToolBlockId,
  isUnrecognizedDiagnosticReason,
  matchTurnEvent,
  normalizeDaemonEvent,
  parseQwenAgentMessageMeta,
  QWEN_AGENT_MESSAGE_META_KEY,
  rebuildDaemonTranscriptBlockIndex,
  type CreateSessionRequest,
  type CreateStandaloneSessionOptions,
  type DaemonApprovalMode,
  type DaemonEvent,
  type DaemonSessionContextStatus,
  type DaemonSseConnectReason,
  type DaemonStandaloneSessionOptions,
  type DaemonTranscriptBlock,
  type DaemonTranscriptState,
  type DaemonTranscriptStore,
  type DaemonTranscriptTruncationDetail,
  type DaemonTurnCompleteData,
  type DaemonUiEvent,
  type DaemonUnrecognizedDiagnostic,
  type RestoreStandaloneSessionRequest,
} from '@qwen-code/sdk/daemon';
import {
  advanceSessionRecoveryGeneration,
  createDaemonSessionActions,
  detachPendingRestoredSession,
  getConnectionAfterSessionClear,
  getPromptSettledKey,
  getWorkspaceModelsAfterSessionClear,
  hasLocallySubmittedPrompt,
  resolveSessionRestoreTimeouts,
  takePendingRestoredSession,
} from './actions.js';
import {
  beginSessionConfigRead,
  getSessionConfigSync,
  observeSessionConfig,
  queueSessionConfigRefresh,
  resetSessionConfigSync,
  type SessionConfigSync,
} from './session-config-sync.js';
import {
  eventPromptId,
  findLiveJournalRepairSuffix,
  findLiveJournalRepairTarget,
  type LiveJournalRepairSuffix,
  type LiveJournalRepairTarget,
} from './live-journal-repair.js';
import {
  detachDaemonClient,
  getStableClientId,
  persistStableClientId,
} from './clientLifecycle.js';
import {
  extractHttpStatus,
  isRecord,
  isAcpChildCapacityError,
} from './httpErrors.js';
import {
  McpAppToolsContext,
  McpAppGeneratedUiContext,
  McpAppGeneratedUiOwnerContext,
  type McpAppGeneratedUiInvalidation,
  type McpAppGeneratedUiOwner,
  type McpAppGeneratedUiOwnerSource,
} from '../../mcpAppHostContext.js';
import { createTrajectoryLiveStore } from '../../trajectory/trajectory-live-store.js';
import { TrajectoryLiveContext } from '../../trajectory/trajectory-live-context.js';
import {
  HookStatisticsContext,
  type HookStatisticsSource,
} from '../../components/messages/hook-statistics-context.js';
import {
  ModRowAsker,
  ModRowAskerContext,
} from '../../components/messages/mod-rows.js';
import { getTranslator } from '../../i18n.js';
import {
  daemonClientSessionContext,
  getDaemonErrorCode,
  getStandaloneConnectionState,
  isDaemonErrorExplicitlyNonRetryable,
  isSessionWriterBlockedCode,
  isStandaloneDaemonSession,
  resolveLiveSessionWorkspaceCwd,
  resolveProviderSessionContext,
  restoreSessionContextMatches,
  sessionContextKey,
} from './session-context.js';
import { useOptionalDaemonWorkspace } from '../workspace/DaemonWorkspaceProvider.js';
import { loadReadyWorkspaceSkills } from '../workspace/load-ready-skills.js';
import {
  applyConfigOptions,
  applySessionConfigContext,
  getConfigOptionsUpdate,
  mapWorkflowMode,
  getCurrentMode,
  getPlanExecutionMode,
  getSessionDisplayName,
  getReplayTokenUsage,
  getTokenCountFromUsage,
  mapProviderStatus,
  mapSessionContextModels,
  mapSessionContextReasoning,
  mapSupportedCommands,
  mapWorkspaceSkills,
  selectGoalStateFromRead,
  updateConnectionFromDaemonEvent,
} from './mappers.js';
import {
  selectDaemonActiveTodoList,
  selectDaemonPendingPermissions,
  selectDaemonStreamingState,
} from './selectors.js';
import {
  clearPassiveAssistantDoneTimer,
  delay,
  getReconnectDelayMs,
  schedulePassiveAssistantDone,
  withActionTimeout,
  type TimerRef,
} from '../timing.js';
import {
  parseSidechannelFollowupSuggestion,
  publishSidechannelFollowupSuggestion,
} from '../followupSidechannel.js';
import {
  parseSidechannelMidTurnInjected,
  publishSidechannelMidTurnInjected,
} from '../midTurnInjectedSidechannel.js';
import { publishSidechannelRemotePrompt } from '../remotePromptSidechannel.js';
import {
  isPendingPromptEvent,
  publishPendingPromptEvent,
} from '../pendingPromptVersion.js';
import {
  MISSING_SESSION_HTTP_STATUSES,
  isMissingSessionHttpStatus,
  resolveConnectionErrorStatus,
} from './status.js';
import type {
  ActivePrompt,
  AddDaemonSessionNotice,
  DaemonActivePromptState,
  DaemonConnectionState,
  DaemonPromptStatus,
  DaemonSessionActions,
  DaemonSessionContextValue,
  DaemonSessionNotice,
  DaemonSessionOwnerGuard,
  DaemonSessionProviderProps,
  DaemonProductSessionContext,
  DaemonPromptSettledEvent,
  DaemonPromptSettledListener,
  DaemonPromptSettlementSubscribe,
  DaemonWorkspaceEventSignals,
  PendingSessionLoad,
  SettledPrompt,
} from './types.js';
import {
  getTurnNotificationContent,
  useTurnNotificationBinding,
} from './turn-notification-context.js';
import { SESSION_TURN_NAVIGATION_FEATURE } from '../../constants/sessions.js';
import {
  createDaemonTurnNavigationStore,
  type DaemonTurnNavigationSnapshot,
  type DaemonTurnNavigationStore,
  type DaemonHistoryNavigationStore,
} from './turn-navigation-store.js';

export type {
  DaemonCommandInfo,
  DaemonConnectionState,
  DaemonConnectionStatus,
  DaemonModelInfo,
  DaemonProductSessionContext,
  DaemonStandaloneConnectionState,
  DaemonNoticeCategory,
  DaemonNoticeOperation,
  DaemonNoticeSeverity,
  DaemonPromptImage,
  DaemonPromptSettledEvent,
  DaemonPromptSettledListener,
  DaemonPromptSettlementOutcome,
  DaemonPromptStatus,
  DaemonSessionActions,
  DaemonSessionContextValue,
  DaemonSessionNotice,
  DaemonSessionProviderProps,
  DaemonTodoItem,
  DaemonTodoList,
  DaemonTodoPriority,
  DaemonTodoStatus,
  DaemonWorkspaceEventSignals,
  SendPromptOptions,
} from './types.js';
export type { DaemonTurnNavigationSnapshot } from './turn-navigation-store.js';

// 【補足】過去の transcript（会話履歴）を遡って読み込むための状態と操作。
// useDaemonTranscriptHistory() 経由で、スクロール上端で追加読み込みする UI から使われる。
// hasMore=まだ古い履歴がある / capacityReached=保持上限に達しこれ以上読み込めない。
export interface DaemonTranscriptHistory {
  hasMore: boolean;
  loading: boolean;
  capacityReached: boolean;
  paginationError: boolean;
  loadMore(options?: { force?: boolean }): Promise<void>;
}

// 【補足】live-journal（デーモン側のリアルタイムイベント記録）が欠けた/切り詰められたときに、
// 永続化済み transcript から不足分を取り直して修復する 1 回分の試行（エピソード）の状態。
// checkpoint は修復開始時点の transcript 状態で、失敗時にここへ戻すために保持する。
interface LiveJournalRepairEpisode {
  sessionId: string;
  target: LiveJournalRepairTarget;
  checkpoint: DaemonTranscriptState;
  markerBlockId?: string;
  observedSnapshotEventIds: ReadonlySet<number>;
  snapshotLastEventId: number;
  lastObservedEventId: number;
  terminalSeen: boolean;
  attempted: boolean;
  controller?: AbortController;
}

interface TranscriptHistoryMaterialization {
  blocks: readonly DaemonTranscriptBlock[];
  droppedModLogIds: ReadonlySet<string>;
  nextOrdinal: number;
  toolBlockByCallId: Record<string, string>;
  permissionBlockByRequestId: Record<string, string>;
  unrecognizedDiagnostics: readonly DaemonUnrecognizedDiagnostic[];
}

// 【補足】取得した履歴ページを transcript に「受け入れ可能か」の判定結果。
// admitted をキーにした判別可能ユニオン型（discriminated union）で、Java の sealed interface +
// パターンマッチに近い。admitted=false の場合はブロック数（count）またはバイト数（bytes）上限超過。
type TranscriptHistoryAdmission =
  | { admitted: true; materialization: TranscriptHistoryMaterialization }
  | {
      admitted: false;
      reason: 'count' | 'bytes';
      pageBlocks: number;
      pageBytes: number;
      /** True when the page can never be admitted, even into an empty window. （空のウィンドウにすら絶対に収まらないページなら true） */
      impossible: boolean;
    };

// 【補足】以下はデーモンが capabilities（対応機能一覧）で広告する feature 名。
// 古いデーモンとの互換のため、機能を使う前にこれらが広告されているかを確認する。
const SESSION_TRANSCRIPT_PAGINATION_FEATURE = 'session_transcript_pagination';
const CLIENT_IDENTITY_FEATURE = 'client_identity';
const GENERATED_UI_STATE_FEATURE = 'generated_ui_state';
const WORKSPACE_ACP_PREHEAT_FEATURE = 'workspace_acp_preheat';
const WORKSPACE_ACP_STATUS_FEATURE = 'workspace_acp_status';
const WORKSPACE_SKILLS_CONFIG_RUNTIME_FEATURE =
  'workspace_skills_config_runtime';
// 【補足】standalone セッション用の承認モード文字列を検証し、DaemonApprovalMode 型に絞り込む。
// 未知の値はサイレントに無視せず例外にする（設定ミスを早期に検出するため）。
function resolveStandaloneApprovalMode(
  value: string | undefined,
): DaemonApprovalMode | undefined {
  if (value === undefined) return undefined;
  if (DAEMON_APPROVAL_MODES.includes(value as DaemonApprovalMode)) {
    return value as DaemonApprovalMode;
  }
  throw new Error(`Unsupported standalone approval mode: ${value}`);
}
// Cap the daemon-advertised restore retry delay: an unbounded value overflows
// setTimeout's 2^31-1 ms limit (firing instantly, retry storm) or leaves the
// UI stuck connecting for hours.
// デーモンが通知してくる「復元処理中」のリトライ待ち時間に上限を設ける。上限が無いと
// setTimeout の上限 2^31-1 ミリ秒を超えて即時発火（リトライの嵐）したり、
// UI が何時間も「接続中」のまま固まったりする。
const RESTORE_IN_PROGRESS_RETRY_MAX_MS = 60_000;

const RECORD_UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// 【補足】デーモンのターン終了イベント（turn_complete 等）を UI 用の 'assistant.done' イベントに変換する。
// 正常終了（end_turn）の turn_complete に branchPoint（会話分岐用のレコード UUID）が付いていれば、
// UUID 形式を検証した上で sourceRecordIds / branchRecordId として引き継ぐ。
function assistantDoneFromTurnEvent(
  event: DaemonEvent,
  reason: string,
): DaemonUiEvent {
  const serverTimestamp = extractServerTimestamp(event);
  const data = isRecord(event.data) ? event.data : undefined;
  const rawBranchPoint =
    event.type === 'turn_complete' &&
    reason === 'end_turn' &&
    isRecord(data?.['branchPoint'])
      ? data['branchPoint']
      : undefined;
  const assistantRecordUuid =
    typeof rawBranchPoint?.['assistantRecordUuid'] === 'string'
      ? rawBranchPoint['assistantRecordUuid']
      : undefined;
  const checkpointUuid =
    typeof rawBranchPoint?.['checkpointUuid'] === 'string'
      ? rawBranchPoint['checkpointUuid']
      : undefined;
  const branchPointValid =
    assistantRecordUuid !== undefined &&
    RECORD_UUID_PATTERN.test(assistantRecordUuid) &&
    checkpointUuid !== undefined &&
    RECORD_UUID_PATTERN.test(checkpointUuid);
  return {
    type: 'assistant.done',
    reason,
    eventId: event.id,
    ...(event.promptId ? { promptId: event.promptId } : {}),
    ...(serverTimestamp !== undefined ? { serverTimestamp } : {}),
    ...(branchPointValid
      ? {
          sourceRecordIds: [assistantRecordUuid],
          branchRecordId: checkpointUuid,
        }
      : {}),
  };
}

function getPersistedReplayRecordId(event: DaemonEvent): string | undefined {
  // A `history_truncated` marker may carry a `recordId` anchor stamped by
  // the daemon's compaction engine — the last recordId it saw before the
  // truncation point. This is the fallback used when the retained window
  // lost every turn-boundary `session_update` (e.g. live-journal cap hit
  // during a single long in-flight turn) and the client would otherwise
  // have no `beforeRecordId` for transcript pagination.
  //
  // 日本語
  // `history_truncated` マーカーには、デーモンのコンパクション（compaction）エンジンが付けた
  // `recordId` アンカー（切り詰め地点より前に見えた最後の recordId）が含まれることがある。
  // これは保持ウィンドウからターン境界の `session_update` がすべて失われた場合
  // （例: 1 つの長い進行中ターンの間に live-journal 上限に達した）のフォールバックで、
  // これが無いとクライアントは transcript ページングに使う `beforeRecordId` を持てない。
  // 【補足】通常は session_update の _meta['qwen.session.recordId'] から取得する（下の分岐）。
  if (event.type === 'history_truncated') {
    try {
      if (!isRecord(event.data)) return undefined;
      return getString(event.data, 'recordId');
    } catch {
      return undefined;
    }
  }
  if (event.type !== 'session_update') {
    return undefined;
  }
  try {
    if (!isRecord(event.data)) return undefined;
    const update = event.data['update'];
    const meta = isRecord(update) ? update['_meta'] : event.data['_meta'];
    return isRecord(meta)
      ? getString(meta, 'qwen.session.recordId')
      : undefined;
  } catch {
    return undefined;
  }
}

// 【補足】history_truncated マーカーが「切り詰め以前の完全な transcript をサーバーから取得可能」
// と示しているか。true なら過去履歴のページング読み込みが可能になる。
function hasFullTranscriptBeforeReplay(event: DaemonEvent): boolean {
  return (
    event.type === 'history_truncated' &&
    isRecord(event.data) &&
    event.data['fullTranscriptAvailable'] === true
  );
}

function isHistoricalReplayMarker(event: DaemonEvent): boolean {
  return (
    hasFullTranscriptBeforeReplay(event) &&
    isRecord(event.data) &&
    event.data['scope'] === undefined
  );
}

// 【補足】永続レコードに紐づかない Mod ログ行（一時的なステータス表示）か。
// これらは容量不足時に最優先で捨ててよいブロック。
function isEvictableModLog(block: DaemonTranscriptBlock): boolean {
  return (
    block.kind === 'status' &&
    block.source === 'mod_log' &&
    !block.sourceRecordIds?.length
  );
}

function reclaimModLogCapacity(
  current: DaemonTranscriptState,
  remainingBlocks: number,
  remainingBytes: number,
  maxBlocks: number,
) {
  // Reclaim ephemeral Mod rows before rejecting any persisted history, just
  // as the transcript store does when trimming live updates.
  // 永続化された履歴を拒否する前に、一時的な Mod 行を先に回収する
  // （transcript ストアがライブ更新をトリミングするときと同じ方針）。
  // 【補足】ブロック数・バイト数が上限内に収まった時点でループを打ち切る。
  const droppedModLogIds = new Set<string>();
  for (const block of current.blocks) {
    if (
      remainingBlocks <= maxBlocks &&
      remainingBytes <= current.maxRetainedBytes
    ) {
      break;
    }
    if (!isEvictableModLog(block)) continue;
    droppedModLogIds.add(block.id);
    remainingBlocks -= 1;
    remainingBytes -= estimateDaemonTranscriptBlockBytes(block);
  }
  return { droppedModLogIds, remainingBlocks, remainingBytes };
}

function materializeTranscriptHistory(
  current: DaemonTranscriptState,
  events: DaemonUiEvent[],
  maxBlocks: number,
): TranscriptHistoryAdmission {
  // Drop fetched events whose source records are already displayed.
  // `beforeRecordId` pagination is exclusive of the anchor but the anchor
  // can sit inside the retained window (e.g. the daemon's transcript
  // backfill for a live-journal overflow returns the latest recordId), so
  // a page may include records the client already shows. Prepend has no
  // other dedup, so without this filter those records would render twice.
  //
  // 日本語
  // すでに表示中のレコードに由来する取得イベントを除外する。
  // `beforeRecordId` によるページングはアンカー自体を含まないが、アンカーが保持ウィンドウの
  // 内側にあることがある（例: live-journal 溢れ時のデーモンの transcript 補完は最新 recordId を返す）。
  // そのためページにはクライアントが既に表示しているレコードが含まれうる。先頭への追加（prepend）
  // には他に重複排除が無いので、このフィルターが無いと同じレコードが二重に描画される。
  const displayedRecordIds = new Set<string>();
  for (const block of current.blocks) {
    for (const recordId of block.sourceRecordIds ?? []) {
      displayedRecordIds.add(recordId);
    }
  }
  for (const diagnostic of current.unrecognizedDiagnostics) {
    for (const recordId of diagnostic.sourceRecordIds ?? []) {
      displayedRecordIds.add(recordId);
    }
  }
  // Secondary content-aware dedup for blocks that carry no recordId — the
  // locally echoed user prompt, which `suppressOwnUserEcho` keeps from ever
  // unioning the daemon's recordId-stamped echo. RecordId dedup is blind to
  // it, so once a trim leaves it as the oldest retained block, a load-older
  // page returning that same prompt's persisted record would materialize a
  // second user block and double-count it. The collision is strictly a
  // boundary pair — the window's oldest block (the echo) against the page's
  // newest user block (that same prompt's persisted record, adjacent to the
  // window) — so only that pair is compared below. Keying on text window-wide
  // would instead drop DISTINCT older prompts the user happened to send twice
  // ("yes", a retry), permanently orphaning their assistant replies.
  // The key must key on echo PRESENCE, not non-empty text: image/file-only
  // prompts submit with empty text, so a `text !== ''` gate would skip their
  // dedup and double-render the prompt. Fold media into the key (image/file
  // counts) so two distinct media-only prompts at the boundary don't collapse.
  //
  // 日本語
  // recordId を持たないブロック向けの、内容ベースの二次的な重複排除。対象はローカルで
  // エコー表示したユーザープロンプトで、`suppressOwnUserEcho` によりデーモン側の
  // recordId 付きエコーと統合されることがない。recordId による重複排除ではこれを検出できないため、
  // トリミングでこれが最古の保持ブロックになった後に「さらに古い履歴を読む」ページが同じプロンプトの
  // 永続レコードを返すと、2 つ目のユーザーブロックが生成されて二重カウントされる。
  // この衝突は厳密に境界の 1 組（ウィンドウ最古のブロック＝エコー と ページ最新のユーザーブロック
  // ＝ウィンドウに隣接する同じプロンプトの永続レコード）でのみ起こるので、下ではその 1 組だけを比較する。
  // ウィンドウ全体でテキストをキーにすると、ユーザーがたまたま 2 回送った別々の古いプロンプト
  // （"yes" やリトライなど）を落としてしまい、対応するアシスタント応答が永久に孤立する。
  // キーは「テキストが空でないこと」ではなく「エコーが存在すること」を基準にしなければならない:
  // 画像/ファイルのみのプロンプトは空テキストで送信されるので、`text !== ''` で絞ると重複排除が
  // スキップされて二重描画される。境界にある 2 つの別々のメディアのみプロンプトが潰れないよう、
  // メディア（画像/ファイル数）もキーに含める。
  // 【補足】\u0000（NUL 文字）は通常テキストに現れない区切り文字として使っている。
  const userBlockBoundaryKey = (
    block: DaemonTranscriptBlock | undefined,
  ): string | undefined => {
    if (block?.kind !== 'user') return undefined;
    const text = (block as { text?: string }).text ?? '';
    const images = (block as { images?: unknown[] }).images?.length ?? 0;
    const files = (block as { files?: unknown[] }).files?.length ?? 0;
    return `${text}\u0000img:${images}\u0000file:${files}`;
  };
  const oldestRetainedBlock = current.blocks[0];
  const boundaryEchoKey =
    (oldestRetainedBlock?.sourceRecordIds?.length ?? 0) === 0
      ? userBlockBoundaryKey(oldestRetainedBlock)
      : undefined;
  const freshEvents =
    displayedRecordIds.size === 0
      ? events
      : events.filter(
          (event) =>
            !event.sourceRecordIds?.some((recordId) =>
              displayedRecordIds.has(recordId),
            ),
        );
  const historyStore = createDaemonTranscriptStore({
    maxBlocks: Number.MAX_SAFE_INTEGER,
    // Trim-free by intent: a media-heavy page would otherwise cross the
    // default byte budget mid-build and evict the page's oldest records,
    // which the exclusive pagination anchor can never re-fetch.
    // 意図的にトリミングしない: そうしないとメディアの多いページが構築途中でデフォルトの
    // バイト予算を超え、ページ内の最古レコードが追い出される。アンカーを含まないページングでは
    // それらを二度と取り直せない。
    maxRetainedBytes: Number.POSITIVE_INFINITY,
    nextOrdinal: current.nextOrdinal,
    retainSubagentBlocks: current.retainSubagentBlocks,
  });
  // 【補足】使い捨ての transcript ストアにページのイベントを流し込み、現在のウィンドウとは独立に
  // ブロック列へ変換（materialize）する。結果は後で mergeTranscriptHistoryBlocks で先頭に結合する。
  historyStore.dispatch(freshEvents);
  const history = historyStore.getSnapshot();
  // Drop the page's newest user block only when it duplicates the window's
  // oldest recordId-less echo (the boundary pair). A same-text user block
  // deeper in older history is a distinct prompt and must survive.
  // ページ最新のユーザーブロックは、ウィンドウ最古の recordId 無しエコーと重複する場合
  // （境界の 1 組）に限り捨てる。より古い履歴にある同じテキストのユーザーブロックは
  // 別のプロンプトなので残さなければならない。
  // 【補足】後ろから走査して最初に見つかった user ブロックだけを判定し、すぐ break する。
  let pageBlockList = history.blocks;
  if (boundaryEchoKey !== undefined) {
    for (let i = history.blocks.length - 1; i >= 0; i -= 1) {
      const block = history.blocks[i];
      if (block?.kind !== 'user') continue;
      if (userBlockBoundaryKey(block) === boundaryEchoKey) {
        pageBlockList = [
          ...history.blocks.slice(0, i),
          ...history.blocks.slice(i + 1),
        ];
      }
      break;
    }
  }
  const mergedBlocks = mergeTranscriptHistoryBlocks(
    current.blocks,
    pageBlockList,
  );
  const mergedBytes = mergedBlocks.reduce(
    (total, block) => total + estimateDaemonTranscriptBlockBytes(block),
    0,
  );
  const pageBytes = mergedBytes - current.retainedBytes;
  const pageBlocks = mergedBlocks.length - current.blocks.length;
  const { droppedModLogIds, remainingBlocks, remainingBytes } =
    reclaimModLogCapacity(current, mergedBlocks.length, mergedBytes, maxBlocks);
  // `impossible` must be evaluated across BOTH dimensions, regardless of
  // which branch rejects: a page that alone fills the whole block window can
  // never be admitted (an anchored window always retains at least one block),
  // and likewise for the byte budget. Equality is already impossible, hence
  // `>=`. A page rejected by one dimension but impossible in the other would
  // route to the re-openable latch whose re-open gate is then unsatisfiable —
  // terminal either way.
  //
  // 日本語
  // `impossible` は、どちらの分岐で拒否されるかに関係なく「両方の次元」で評価しなければならない:
  // 単独でブロックウィンドウ全体を埋めるページは決して受け入れられない（アンカー付きウィンドウは
  // 常に最低 1 ブロックを保持する）し、バイト予算も同様。等号の時点で既に不可能なので `>=` を使う。
  // 一方の次元で拒否されたが他方では不可能、というページは、再オープン可能なラッチ（latch）に
  // 回されるが、その再オープン条件は満たし得ない — どちらにせよ終端状態になる。
  const impossible =
    pageBlocks >= maxBlocks || pageBytes >= current.maxRetainedBytes;
  // Count admission: an over-count merge stays untrimmed while the session
  // is idle, and the next live trim evicts the freshly prepended oldest
  // records, which the exclusive pagination anchor can never re-fetch — a
  // permanent silent gap. Reject atomically.
  // ブロック数による受け入れ判定: 上限超過のマージはセッションがアイドルの間はトリミングされずに
  // 残るが、次のライブトリミングで先頭に追加したばかりの最古レコードが追い出される。アンカーを
  // 含まないページングではそれを取り直せず、永久に気づかれない欠落になる。だから丸ごと拒否する。
  if (remainingBlocks > maxBlocks) {
    return {
      admitted: false,
      reason: 'count',
      pageBlocks,
      pageBytes,
      impossible,
    };
  }
  // Byte-budget admission: same silent-gap hazard as the count cap — an
  // over-budget merge is evicted oldest-first by the next live trim.
  // バイト予算による受け入れ判定: ブロック数上限と同じ「気づかれない欠落」の危険がある —
  // 予算超過のマージは次のライブトリミングで古い順に追い出される。
  if (remainingBytes > current.maxRetainedBytes) {
    return {
      admitted: false,
      reason: 'bytes',
      pageBlocks,
      pageBytes,
      impossible,
    };
  }
  return {
    admitted: true,
    materialization: {
      blocks: pageBlockList,
      droppedModLogIds,
      nextOrdinal: history.nextOrdinal,
      toolBlockByCallId: history.toolBlockByCallId,
      permissionBlockByRequestId: history.permissionBlockByRequestId,
      // History pages can carry frames recorded by newer daemon versions, exactly
      // forward-compat case the sidechannel exists for (#8823); keep them
      // instead of dropping the throwaway store's diagnostics.
      // 履歴ページには新しいバージョンのデーモンが記録したフレームが含まれうる。これはまさに
      // サイドチャネルが存在する理由である前方互換のケース（#8823）なので、使い捨てストアの
      // 診断情報を捨てずに保持する。
      unrecognizedDiagnostics: history.unrecognizedDiagnostics,
    },
  };
}

// 【補足】履歴ページのブロック（古い）を現在のブロック（新しい）の前に結合する。
// 同じ promptId の prompt_cancelled（キャンセル表示）が両方にある場合は、現在側のブロックを残しつつ
// 永続化側の経過時間・タイムスタンプ・recordId で上書きし、履歴側の重複は除外する。
function mergeTranscriptHistoryBlocks(
  current: readonly DaemonTranscriptBlock[],
  history: readonly DaemonTranscriptBlock[],
): DaemonTranscriptBlock[] {
  const cancellations = new Map(
    history
      .filter((block) => block.kind === 'prompt_cancelled' && block.promptId)
      .map((block) => [block.promptId, block]),
  );
  const displayedCancelledPromptIds = new Set<string>();
  const updated = current.map((block) => {
    if (block.kind !== 'prompt_cancelled' || !block.promptId) return block;
    displayedCancelledPromptIds.add(block.promptId);
    const persisted = cancellations.get(block.promptId);
    if (
      persisted?.kind !== 'prompt_cancelled' ||
      persisted.elapsedMs === undefined
    ) {
      return block;
    }
    return {
      ...block,
      elapsedMs: persisted.elapsedMs,
      serverTimestamp: persisted.serverTimestamp,
      sourceRecordIds: persisted.sourceRecordIds,
    };
  });
  return [
    ...history.filter(
      (block) =>
        block.kind !== 'prompt_cancelled' ||
        !block.promptId ||
        !displayedCancelledPromptIds.has(block.promptId),
    ),
    ...updated,
  ];
}

function applyTranscriptHistory(
  current: DaemonTranscriptState,
  history: TranscriptHistoryMaterialization,
): DaemonTranscriptState {
  // A page-resurrected real block mapping must win over the current window's
  // TRIMMED sentinel for the same callId — otherwise the resurrected block is
  // orphaned and every later live update for that tool hits the sentinel
  // branch (a false "output trimmed" error block plus dropped updates).
  // Real-vs-real collisions cannot occur (the recordId dedup filter drops
  // already-displayed records before materialization).
  //
  // 日本語
  // 【補足】受け入れ済みの履歴ページを現在の transcript 状態に適用する関数。
  // ページから復活した本物のブロック対応付けは、同じ callId に対する現在ウィンドウの
  // TRIMMED センチネル（トリミング済みを表す番兵値）より優先されなければならない。
  // そうしないと復活したブロックが孤立し、そのツールへの以降のライブ更新がすべてセンチネル分岐に
  // 入ってしまう（誤った「出力がトリミングされました」エラーブロックと更新の欠落）。
  // 本物同士の衝突は起こらない（recordId による重複排除で、表示済みレコードは materialize 前に除外済み）。
  const toolBlockByCallId: Record<string, string> = {
    ...history.toolBlockByCallId,
  };
  for (const [callId, blockId] of Object.entries(current.toolBlockByCallId)) {
    if (
      isTrimmedToolBlockId(blockId) &&
      toolBlockByCallId[callId] !== undefined
    ) {
      continue;
    }
    toolBlockByCallId[callId] = blockId;
  }
  // A resurrected tool is live content again; clear its trimmed-notification
  // flag so a future re-trim reports it once instead of staying silent.
  // 復活したツールは再びライブなコンテンツなので、トリミング通知済みフラグをクリアする。
  // これにより将来再びトリミングされたときに黙ったままにならず、1 回通知される。
  const trimmedToolNotificationByCallId: Record<string, true> = {
    ...current.trimmedToolNotificationByCallId,
  };
  for (const callId of Object.keys(history.toolBlockByCallId)) {
    delete trimmedToolNotificationByCallId[callId];
  }
  // Same sentinel-aware merge for permission blocks: a page-resurrected real
  // mapping must win over the current window's TRIMMED_PERMISSION sentinel, or
  // a resurrected pending permission never flips to resolved (the permission
  // upsert/resolve paths early-return on the sentinel).
  // パーミッションブロックにも同じセンチネルを考慮したマージを行う: ページから復活した本物の
  // 対応付けは現在ウィンドウの TRIMMED_PERMISSION センチネルに優先しなければならない。そうしないと
  // 復活した保留中パーミッションが解決済みに切り替わらない（upsert/resolve 処理はセンチネルなら早期 return する）。
  const permissionBlockByRequestId: Record<string, string> = {
    ...history.permissionBlockByRequestId,
  };
  for (const [requestId, blockId] of Object.entries(
    current.permissionBlockByRequestId,
  )) {
    if (
      isTrimmedPermissionBlockId(blockId) &&
      permissionBlockByRequestId[requestId] !== undefined
    ) {
      continue;
    }
    permissionBlockByRequestId[requestId] = blockId;
  }
  const retainedBlocks =
    history.droppedModLogIds.size > 0
      ? current.blocks.filter(
          (block) => !history.droppedModLogIds.has(block.id),
        )
      : current.blocks;
  const blocks = mergeTranscriptHistoryBlocks(retainedBlocks, history.blocks);
  return {
    ...current,
    blocks,
    blockIndexById: rebuildDaemonTranscriptBlockIndex(blocks),
    retainedBytes: blocks.reduce(
      (total, block) => total + estimateDaemonTranscriptBlockBytes(block),
      0,
    ),
    nextOrdinal: history.nextOrdinal,
    toolBlockByCallId,
    trimmedToolNotificationByCallId,
    permissionBlockByRequestId,
    // History entries are older than anything received live, so they go
    // first; the slice keeps the newest entries within the sidechannel cap.
    // 履歴のエントリはライブで受信したどれよりも古いので先頭に置く。slice(-N) で
    // サイドチャネルの上限内に収まるよう最新のものだけを残す。
    unrecognizedDiagnostics: [
      ...history.unrecognizedDiagnostics,
      ...current.unrecognizedDiagnostics,
    ].slice(-UNRECOGNIZED_DIAGNOSTICS_LIMIT),
  };
}

function boundedString(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== 'string' || value.length === 0) return undefined;
  return value.length <= maxLength ? value : `${value.slice(0, maxLength)}…`;
}

// 【補足】サブエージェント（agent/task ツール）の tool.update イベントを、UI 表示に必要な
// フィールドだけに絞り込んだ（射影した）イベントへ変換する。文字列は boundedString で長さを制限し、
// 巨大な rawInput/rawOutput をメインの transcript にそのまま保持しないようにする。
// Extract<Union, {...}> はユニオン型から条件に合うメンバーだけを取り出す TypeScript のユーティリティ型。
function projectSubagentToolUpdate(
  event: Extract<DaemonUiEvent, { type: 'tool.update' }>,
): DaemonUiEvent {
  const rawInput = isRecord(event.rawInput) ? event.rawInput : undefined;
  const rawOutput = isRecord(event.rawOutput) ? event.rawOutput : undefined;
  const name = event.toolName?.toLowerCase();
  const isSubagent =
    name === 'agent' ||
    name === 'task' ||
    typeof rawInput?.['subagent_type'] === 'string' ||
    rawOutput?.['type'] === 'task_execution';
  if (!isSubagent) return event;

  const executionSummary = isRecord(rawOutput?.['executionSummary'])
    ? rawOutput['executionSummary']
    : undefined;
  const subagentType = boundedString(rawInput?.['subagent_type'], 120);
  const prompt = boundedString(rawInput?.['prompt'], 240);
  const description = boundedString(rawInput?.['description'], 240);
  const workingDir = boundedString(rawInput?.['working_dir'], 240);
  const agentName = boundedString(rawInput?.['name'], 120);
  const todoId =
    typeof rawInput?.['todo_id'] === 'string' ? rawInput['todo_id'] : undefined;
  const subagentName = boundedString(rawOutput?.['subagentName'], 120);
  const subagentColor = boundedString(rawOutput?.['subagentColor'], 80);
  const taskDescription = boundedString(rawOutput?.['taskDescription'], 240);
  const status = boundedString(rawOutput?.['status'], 80);
  const taskStatus = status ?? event.status;
  const settled =
    taskStatus === 'completed' ||
    taskStatus === 'failed' ||
    taskStatus === 'cancelled';
  const executionMode = rawOutput?.['executionMode'];
  const terminateReason = boundedString(rawOutput?.['terminateReason'], 240);
  const skills = Array.isArray(rawOutput?.['skills'])
    ? rawOutput['skills']
        .slice(0, 32)
        .flatMap((skill) =>
          boundedString(skill, 120) ? [boundedString(skill, 120)!] : [],
        )
    : [];
  const projectedInput = rawInput
    ? {
        ...(subagentType ? { subagent_type: subagentType } : {}),
        ...(prompt ? { prompt } : {}),
        ...(description ? { description } : {}),
        ...(todoId ? { todo_id: todoId } : {}),
        ...(typeof rawInput['run_in_background'] === 'boolean'
          ? { run_in_background: rawInput['run_in_background'] }
          : {}),
        ...(workingDir ? { working_dir: workingDir } : {}),
        ...(agentName ? { name: agentName } : {}),
      }
    : undefined;
  const projectedOutput = rawOutput
    ? {
        ...(rawOutput['type'] === 'task_execution'
          ? { type: 'task_execution' }
          : {}),
        ...(subagentName ? { subagentName } : {}),
        ...(subagentColor ? { subagentColor } : {}),
        ...(taskDescription ? { taskDescription } : {}),
        ...(status ? { status } : {}),
        ...(isTaskExecutionMode(executionMode) ? { executionMode } : {}),
        ...(typeof rawOutput['subagentSessionReady'] === 'boolean'
          ? { subagentSessionReady: rawOutput['subagentSessionReady'] }
          : {}),
        ...(terminateReason ? { terminateReason } : {}),
        ...(skills.length > 0 ? { skills } : {}),
        ...(settled && typeof rawOutput['tokenCount'] === 'number'
          ? { tokenCount: rawOutput['tokenCount'] }
          : {}),
        ...(executionSummary
          ? {
              executionSummary: {
                ...(settled
                  ? Object.fromEntries(
                      [
                        'inputTokens',
                        'outputTokens',
                        'thoughtTokens',
                        'cachedTokens',
                        'totalTokens',
                      ]
                        .filter(
                          (key) => typeof executionSummary[key] === 'number',
                        )
                        .map((key) => [key, executionSummary[key]]),
                    )
                  : {}),
                ...(typeof executionSummary['totalToolCalls'] === 'number'
                  ? { totalToolCalls: executionSummary['totalToolCalls'] }
                  : {}),
                ...(typeof executionSummary['totalDurationMs'] === 'number'
                  ? { totalDurationMs: executionSummary['totalDurationMs'] }
                  : {}),
              },
            }
          : {}),
      }
    : undefined;

  return {
    ...event,
    ...(projectedInput && Object.keys(projectedInput).length > 0
      ? { rawInput: projectedInput }
      : { rawInput: undefined }),
    ...(projectedOutput && Object.keys(projectedOutput).length > 0
      ? { rawOutput: projectedOutput }
      : { rawOutput: undefined }),
    content: undefined,
    details: undefined,
  };
}

// 【補足】メイン transcript 用にイベントを射影する。サブエージェント内部のイベント
// （parentToolCallId を持つもの）はメイン側では捨て、サブエージェントの tool.update は縮約する。
// 'parentToolCallId' in event は「プロパティを持つか」でユニオン型を絞り込む型ガード（in 演算子）。
function projectMainTranscriptEvents(events: DaemonUiEvent[]): DaemonUiEvent[] {
  const projected: DaemonUiEvent[] = [];
  for (const event of events) {
    if ('parentToolCallId' in event && event.parentToolCallId) {
      continue;
    }
    projected.push(
      event.type === 'tool.update' ? projectSubagentToolUpdate(event) : event,
    );
  }
  return projected;
}

export const projectMainTranscriptEventsForTesting =
  projectMainTranscriptEvents;

// 【補足】以下は React Context 群。関心ごとに Context を分けているのは、ある値（例: 接続状態）
// の変化で、別の値（例: アクション）だけを使うコンポーネントまで再レンダリングされるのを避けるため。
// 初期値 undefined は「Provider の外で使われた」ことを検出するためで、各 use* フックで例外にする。
const DaemonStoreContext = createContext<DaemonTranscriptStore | undefined>(
  undefined,
);
const DaemonConnectionContext = createContext<
  DaemonConnectionState | undefined
>(undefined);
const DaemonActionsContext = createContext<DaemonSessionActions | undefined>(
  undefined,
);
const DaemonTranscriptHistoryContext = createContext<
  DaemonTranscriptHistory | undefined
>(undefined);
const DaemonTurnNavigationContext = createContext<
  DaemonHistoryNavigationStore | undefined
>(undefined);
const DaemonPromptStatusContext = createContext<DaemonPromptStatus | undefined>(
  undefined,
);
const DaemonPromptSettlementContext = createContext<
  DaemonPromptSettlementSubscribe | undefined
>(undefined);
interface SessionNoticesValue {
  notices: readonly DaemonSessionNotice[];
  dismissNotice(id: string): void;
  clearNotices(): void;
}

type SessionNoticeInput = Parameters<AddDaemonSessionNotice>[0];

const DaemonSessionNoticesContext = createContext<
  SessionNoticesValue | undefined
>(undefined);
const DaemonWorkspaceEventSignalsContext = createContext<
  DaemonWorkspaceEventSignals | undefined
>(undefined);
const DaemonSessionOwnerGuardContext = createContext<
  DaemonSessionOwnerGuard | undefined
>(undefined);

// 【補足】MCP App の生成 UI（generated UI）の状態の無効化通知とスコープ登録を扱うライフサイクル。
// Pick<T, K> は型 T から指定プロパティだけを抜き出すユーティリティ型、& は交差型（両方を満たす型）。
// 同じデーモン（baseUrl/token）・同じワークスペースの Provider 同士で共有されるスコープ単位で動く。
type GeneratedUiLifecycle = Pick<
  McpAppGeneratedUiOwner,
  'subscribeInvalidation' | 'invalidate'
> & {
  registerScope(scope: GeneratedUiScope): () => void;
  captureSessionDeletion(
    owner: GeneratedUiScope,
    workspaceCwd: string | undefined,
  ): (sessionIds: readonly string[]) => void;
};

interface GeneratedUiScope {
  id: string;
  baseUrl?: string;
  token?: string;
  workspaceCwd?: string;
}

function findGeneratedUiScope(
  candidates: Array<GeneratedUiScope | undefined>,
  baseUrl: string | undefined,
  token: string | undefined,
  workspaceCwd: string | undefined,
) {
  return candidates.find(
    (scope) =>
      scope &&
      scope.baseUrl === baseUrl &&
      scope.token === token &&
      scope.workspaceCwd === workspaceCwd,
  );
}

let nextGeneratedUiScopeId = 0;

const GeneratedUiScopeContext = createContext<
  { scope: GeneratedUiScope; lifecycle: GeneratedUiLifecycle } | undefined
>(undefined);

/**
 * Subset of TERMINAL_SESSION_HTTP_STATUSES that represent **credential
 * failures** (vs session-not-found 404/410). Auth failures should NOT enter
 * the reconnect loop even when `autoReconnect: true` — retrying with the
 * same bad token loops forever, hammering the server with bad credentials
 * and risking transcript wipes if reconnect later attaches a different
 * session and hits the sessionId-change `store.reset()` branch.
 *
 * 404/410 (session-not-found) leave the requested session disconnected instead
 * of silently creating a replacement empty session.
 *
 * Most 413 responses will not resolve on their own; blindly retrying loops
 * forever, clears the visible error, and repeatedly cold-spawn ACP
 * workers. An explicitly retryable memory-pressure error is the exception:
 * reopening after the daemon has headroom is safe, while the deterministic
 * oversized-input cases remain terminal.
 *
 * 日本語
 * TERMINAL_SESSION_HTTP_STATUSES のうち **認証情報の失敗** を表すもの（セッション未検出の
 * 404/410 とは区別）。認証失敗は `autoReconnect: true` でも再接続ループに入れてはならない —
 * 同じ不正トークンでの再試行は永久にループしてサーバーに不正な認証情報を送り続け、さらに再接続が
 * 後で別のセッションにアタッチして sessionId 変更時の `store.reset()` 分岐に入ると、
 * transcript が消去される危険もある。
 *
 * 404/410（セッション未検出）は、空の代替セッションを黙って作るのではなく、要求されたセッションを
 * 切断状態のままにする。
 *
 * 413 の多くは自然には解消しない。闇雲に再試行すると永久にループし、表示中のエラーを消し、
 * ACP ワーカーを何度もコールドスタートさせてしまう。例外は明示的に再試行可能とされたメモリ逼迫
 * エラーで、デーモンに余裕ができてから開き直すのは安全。一方、入力が大きすぎるという決定的な
 * ケースは終端扱いのままとする。
 */
const AUTH_FAILURE_HTTP_STATUSES = new Set([401, 403]);
const TERMINAL_SESSION_HTTP_STATUSES = new Set([
  ...AUTH_FAILURE_HTTP_STATUSES,
  ...MISSING_SESSION_HTTP_STATUSES,
  413,
]);
// Cap automatic retries for retryable HTTP 413 responses so a persistent
// memory-pressure failure cannot loop forever rebuilding a large index.
// 再試行可能な HTTP 413 の自動リトライ回数に上限を設け、メモリ逼迫が続く場合に
// 大きなインデックスの再構築を永久に繰り返さないようにする。
const MAX_RETRYABLE_PAYLOAD_TOO_LARGE_ATTEMPTS = 3;

// 【補足】ハートビート（定期的な生存確認リクエスト）の連続失敗数を追跡する状態。
// heartbeatFailureThreshold 回連続で失敗したら接続断とみなして再接続に移る。
interface HeartbeatFailureState {
  session?: DaemonSessionClient;
  consecutiveFailures: number;
  lastHttpError?: { status: number; message: string };
}

// Keep enough transcript history for large daemon replay streams so event order
// and subagent grouping survive replay. Rendering is virtualized, but message
// normalization still rebuilds from retained blocks today, so this default is a
// history-preservation tradeoff rather than a claim that large transcripts are
// CPU-free. This is a block-COUNT ceiling; the memory ceiling is enforced
// separately by the transcript store's retention byte budget, because blocks
// can carry large raw tool payloads (an implicit 200k window let a single busy
// session exhaust renderer memory). Callers can pass a smaller maxBlocks in
// constrained contexts.
//
// 日本語
// デーモンの大きなリプレイストリームでもイベント順序とサブエージェントのグルーピングが
// 保たれるよう、十分な transcript 履歴を保持する。描画は仮想化（virtualized）されているが、
// メッセージの正規化は現状まだ保持ブロック全体から再構築されるので、このデフォルトは
// 「大きな transcript でも CPU 負荷が無い」という主張ではなく、履歴保持とのトレードオフである。
// これはブロック「数」の上限で、メモリの上限は transcript ストアの保持バイト予算で別途強制される
// （ブロックは大きな生のツールペイロードを持ちうるため。暗黙の 200k ウィンドウでは、忙しい
// セッション 1 つでレンダラーのメモリを使い果たした）。制約のある環境では呼び出し側が
// より小さい maxBlocks を渡せる。
export const DEFAULT_MAX_BLOCKS = 50_000;
// 【補足】受信イベントをまとめて transcript ストアへ流す間隔（約 1 フレーム = 16ms）。
// イベントごとに再レンダリングするとストリーミング時に重くなるため、バッチ化している。
const TRANSCRIPT_DISPATCH_BATCH_MS = 16;

const INITIAL_WORKSPACE_EVENT_SIGNALS: DaemonWorkspaceEventSignals = {
  memoryVersion: 0,
  agentsVersion: 0,
  toolsVersion: 0,
  settingsVersion: 0,
  skillsVersion: 0,
  mcpVersion: 0,
  extensionsVersion: 0,
  artifactsVersion: 0,
  sourcesVersion: 0,
  initVersion: 0,
  authVersion: 0,
};

// 【補足】「このセッションはハンドラーで処理されなかった」ことを表す一意な番兵値。
// Symbol は他のどんな値とも等しくならないので、undefined/null と区別して判定できる。
const UNHANDLED_SESSION = Symbol('unhandled session');

// 【補足】ワークスペース以外（standalone 等）のセッション文脈なら、セッション固有の状態をクリアする。
function clearNonWorkspaceSessionState(
  current: DaemonConnectionState,
): DaemonConnectionState {
  return current.sessionContext !== undefined &&
    current.sessionContext.kind !== 'workspace'
    ? getConnectionAfterSessionClear(current, current.sessionId)
    : current;
}

// 【補足】props の sessionContext オブジェクトが毎回新しく作られても、内容の識別キー
// （sessionContextKey）が同じなら前回と同じ参照を返すカスタムフック。
// useEffect の依存配列が参照比較なので、無用な再接続を防ぐために必要。
function useStableProductSessionContext(
  context: DaemonProductSessionContext | undefined,
): DaemonProductSessionContext | undefined {
  const identity = sessionContextKey(context);
  const stableRef = useRef({ identity, context });
  if (stableRef.current.identity !== identity) {
    stableRef.current = { identity, context };
  }
  return stableRef.current.context;
}

// 【補足】sessionId → このクライアントがローカルで送信（バインド）した promptId 集合。
// 自分が送ったプロンプトか、他クライアントから送られたプロンプトかを区別するのに使う。
type LocallyBoundPromptIds = Map<string, Set<string>>;

function bindPrompt(
  bound: LocallyBoundPromptIds,
  sessionId: string,
  promptId: string,
): void {
  const promptIds = bound.get(sessionId) ?? new Set<string>();
  promptIds.add(promptId);
  bound.set(sessionId, promptIds);
}

function unbindPrompt(
  bound: LocallyBoundPromptIds,
  sessionId: string,
  promptId: string,
): void {
  const promptIds = bound.get(sessionId);
  promptIds?.delete(promptId);
  if (promptIds?.size === 0) bound.delete(sessionId);
}

// 【補足】本ファイルの中心となる Provider コンポーネント。約 5,600 行の巨大な関数で、内部の
// useRef / useState / useEffect / useCallback 群がセッション接続のライフサイクル全体を担う。
// 大まかな流れ:
//   1. props とワークスペース文脈から baseUrl/token/sessionContext を解決
//   2. autoConnect なら、セッションの作成 or ロード（restore）→ SSE イベントストリーム購読
//   3. 受信イベントを normalizeAndFilterEvent → バッチ化して transcript ストアへ dispatch
//   4. 切断時は指数バックオフで再接続、ハートビートで死活監視
//   5. 各 Context に値を供給し、children を描画
// props の分割代入（destructuring）では `= 値` でデフォルト値を与えている（Java には無い構文）。
export function DaemonSessionProvider(props: DaemonSessionProviderProps) {
  const {
    baseUrl,
    token,
    workspaceCwd,
    sessionContext,
    sessionAdapter,
    sessionId,
    clientId,
    sessionSourceType,
    createSessionRequest,
    maxQueued = 1024,
    maxBlocks = DEFAULT_MAX_BLOCKS,
    maxRetainedBytes,
    historyPageSize,
    subagentTranscriptMode = 'full',
    suppressOwnUserEcho = true,
    includeRawEvent = false,
    prefetchGitBranch = true,
    prefetchSkills = true,
    autoConnect = true,
    autoReconnect = true,
    restartEventStreamOnPrompt = false,
    reconnectDelayMs = 1_000,
    maxReconnectDelayMs = 10_000,
    heartbeatIntervalMs = 30_000,
    heartbeatFailureThreshold = 3,
    loadWarnings,
    children,
  } = props;
  const workspace = useOptionalDaemonWorkspace();
  const availability = useDaemonAvailability();
  const availabilityController = useDaemonAvailabilityController();
  const hasSessionAdapter = sessionAdapter !== undefined;
  const sessionAdapterRef = useRef(sessionAdapter);
  sessionAdapterRef.current = sessionAdapter;
  const adapterOwnedSessionsRef = useRef(new WeakSet<DaemonSessionClient>());
  const availabilityRef = useRef(availabilityController);
  availabilityRef.current = availabilityController;
  const resolvedBaseUrl = baseUrl ?? workspace?.baseUrl;
  const resolvedToken = token ?? workspace?.token;
  const resolveSessionClient = useCallback(() => {
    const adapter = sessionAdapterRef.current;
    return (
      workspaceClientRef.current ??
      (adapter
        ? adapter.createClient(
            { baseUrl: resolvedBaseUrl!, token: resolvedToken },
            DaemonClient,
          )
        : createDaemonClient({
            baseUrl: resolvedBaseUrl!,
            token: resolvedToken,
          }))
    );
  }, [resolvedBaseUrl, resolvedToken]);
  const sessionContextResolution = useMemo(() => {
    try {
      return {
        value: resolveProviderSessionContext(
          sessionContext,
          workspaceCwd,
          workspace?.workspaceCwd,
        ),
      };
    } catch (error) {
      return {
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }, [sessionContext, workspace?.workspaceCwd, workspaceCwd]);
  const resolvedSessionContext = useStableProductSessionContext(
    sessionContextResolution.value,
  );
  const sessionContextResolutionError = sessionContextResolution.error;
  const resolvedWorkspaceCwd =
    resolvedSessionContext?.kind === 'workspace'
      ? resolvedSessionContext.cwd
      : undefined;
  const sessionCapabilitiesRef = useRef<DaemonConnectionState['capabilities']>(
    workspace?.capabilities,
  );
  const workspaceClientRef = useRef(workspace?.client);
  workspaceClientRef.current = workspace?.client;
  const workspaceCapabilitiesRef = useRef(workspace?.capabilities);
  workspaceCapabilitiesRef.current = workspace?.capabilities;
  const workspaceGetCapabilitiesRef = useRef(workspace?.getCapabilities);
  workspaceGetCapabilitiesRef.current = workspace?.getCapabilities;
  const workspaceAcpPreheatInFlightRef = useRef(false);
  const initialRestoreSessionIdRef = useRef(sessionId);
  const initialRestoreSessionId = initialRestoreSessionIdRef.current;
  // Captured once at mount: if the host did not provide an initial session,
  // keep the provider empty until the first prompt creates one. Later
  // sessionId prop changes are handled by the controlled-session effect below.
  // マウント時に一度だけ取得する: ホストが初期セッションを渡さなかった場合は、最初のプロンプトで
  // セッションが作られるまで Provider を空のままにする。以降の sessionId prop の変化は、
  // 下の「制御されたセッション（controlled-session）」用 effect が扱う。
  const shouldDeferInitialSessionCreation =
    initialRestoreSessionId === undefined;
  const resolvedWorkspaceCwdRef = useRef(resolvedWorkspaceCwd);
  resolvedWorkspaceCwdRef.current = resolvedWorkspaceCwd;
  // Restore-time attribution is read inside the reconnect/restore effect;
  // mirror it so a host prop change never re-triggers a session load.
  // 復元時の帰属情報（sessionSourceType）は再接続/復元 effect の中で読まれる。ref に写しておくことで、
  // ホスト側の prop 変更がセッションのロードを再トリガーしないようにする。
  // 【補足】この「xxxRef.current = xxx」パターンは、effect の依存配列に入れずに最新値を参照するための
  // React の定石（useRef は再レンダリングを起こさない可変の箱で、Java のフィールドに近い）。
  const sessionSourceTypeRef = useRef(sessionSourceType);
  sessionSourceTypeRef.current = sessionSourceType;
  const resolvedSessionContextRef = useRef(resolvedSessionContext);
  resolvedSessionContextRef.current = resolvedSessionContext;
  const sessionContextResolutionErrorRef = useRef(
    sessionContextResolutionError,
  );
  sessionContextResolutionErrorRef.current = sessionContextResolutionError;
  const activeSessionContextRef = useRef(resolvedSessionContext);
  const activeWorkspaceCwdRef = useRef(resolvedWorkspaceCwd);
  if (resolvedWorkspaceCwd) {
    activeWorkspaceCwdRef.current = resolvedWorkspaceCwd;
  }

  // 【補足】sessionRef は現在アクティブなセッションクライアント。非同期処理の完了時に
  // 「まだ同じセッションか」を確認する（古い応答を捨てる）ための比較対象として多用される。
  const sessionRef = useRef<DaemonSessionClient | undefined>(undefined);
  const sessionConfigGenerationRef = useRef(
    new WeakMap<DaemonSessionClient, SessionConfigSync>(),
  );
  const workflowModeSessionRef = useRef<DaemonSessionClient | undefined>(
    undefined,
  );
  const sessionRecoveryGenerationRef = useRef(
    new WeakMap<DaemonSessionClient, number>(),
  );
  // 【補足】過去履歴ページングの内部状態（可変）。beforeRecordId / cursor は次に読むページの位置、
  // capacityReached は保持上限に達したことを示すラッチ（latch: 一度立つと条件を満たすまで戻らないフラグ）。
  // UI に見せる部分だけを下の transcriptHistoryState（React state）に複製して再描画を起こす。
  const transcriptHistoryRef = useRef<{
    sessionId?: string;
    beforeRecordId?: string;
    cursor?: string;
    hasMore: boolean;
    persistedReachable?: boolean;
    loading: boolean;
    capacityReached: boolean;
    paginationError: boolean;
    /**
     * Footprint of the last page rejected by admission. The eviction
     * re-open of the capacity latch consults it so the affordance only
     * reappears once enough capacity has been freed for that page to be
     * admitted; undefined when the latch came from replay saturation.
     *
     * 日本語
     * 受け入れ判定で最後に拒否されたページの大きさ（ブロック数・バイト数）。容量ラッチを
     * 追い出し（eviction）によって再オープンする際にこれを参照し、そのページが受け入れられる
     * だけの容量が空いたときにだけ「さらに読み込む」導線を再表示する。ラッチがリプレイの
     * 飽和によるものなら undefined。
     */
    rejectedPage?: { blocks: number; bytes: number };
  }>({
    hasMore: false,
    loading: false,
    capacityReached: false,
    paginationError: false,
  });
  const [transcriptHistoryState, setTranscriptHistoryState] = useState({
    hasMore: false,
    loading: false,
    capacityReached: false,
    paginationError: false,
  });
  // Monotonic counter bumped whenever a block trim invalidates the
  // pagination position (the anchor record may have been evicted). A
  // load-older fetch captures it before the await and drops the page if it
  // moved mid-fetch, so a stale page can never advance the anchor below the
  // evicted band.
  // ブロックのトリミングでページング位置が無効になる（アンカーレコードが追い出された可能性がある）
  // たびに増やす単調増加カウンター。古い履歴の取得は await の前にこれを控えておき、取得中に
  // 値が変わっていたらページを捨てる。これにより、古くなったページが追い出された範囲より下に
  // アンカーを進めてしまうことは決して起こらない。
  // 【補足】このコメントは 2 行下の paginationGenerationRef の説明（間に trajectoryLiveStore の
  // 生成が挟まっている）。
  const trajectoryLiveStore = useMemo(() => createTrajectoryLiveStore(), []);
  const paginationGenerationRef = useRef(0);
  // 【補足】transcript ストア本体（SDK の createDaemonTranscriptStore）。Provider の生存期間中
  // 1 つだけ作る。onTruncation はストアがブロックを上限超過で切り詰めたときのコールバックで、
  // ここでページングのアンカー再設定や「さらに読み込む」導線の再オープンを行う。
  const store = useMemo(
    () =>
      createDaemonTranscriptStore({
        maxBlocks,
        ...(maxRetainedBytes !== undefined ? { maxRetainedBytes } : {}),
        retainSubagentBlocks: subagentTranscriptMode === 'full',
        onTruncation: (detail) => {
          if (detail.kind !== 'blocks') return;
          const history = transcriptHistoryRef.current;
          const activeSession = sessionRef.current;
          if (!activeSession || history.sessionId !== activeSession.sessionId) {
            return;
          }
          // Trimming evicts oldest-first, so it can remove the very record
          // the exclusive `beforeRecordId` anchor points at; the daemon
          // never returns the anchor itself, so the evicted stretch would
          // become unreachable. Re-anchor to the oldest retained record and
          // atomically drop a stale cursor (loadMore prefers cursor over
          // beforeRecordId, and a cursor-addressed position can never be
          // re-based after the blocks it points past are evicted). A rewind
          // (`evictedOldest === false`) drops the newest blocks and leaves
          // the oldest anchor intact, so it must not trigger re-anchoring.
          //
          // 日本語
          // トリミングは古い順に追い出すので、アンカーを含まない `beforeRecordId` が指すレコード
          // そのものを消してしまうことがある。デーモンはアンカー自体を決して返さないため、追い出された
          // 範囲は到達不能になる。そこで最古の保持レコードにアンカーを付け直し、同時に古い cursor を
          // 破棄する（loadMore は beforeRecordId より cursor を優先し、cursor で指定した位置は、その先の
          // ブロックが追い出された後では基準を付け替えられない）。巻き戻し（`evictedOldest === false`）
          // は最新側のブロックを落とし、最古のアンカーはそのまま残すので、再アンカーを起こしてはならない。
          if (detail.evictedOldest !== false) {
            history.persistedReachable = true;
            if (detail.oldestRetainedRecordId !== undefined) {
              history.beforeRecordId = detail.oldestRetainedRecordId;
              history.cursor = undefined;
              // A re-anchoring trim invalidates a latched rejectedPage
              // footprint: the daemon (exclusive-before, served from disk)
              // re-serves the evicted band on the next fetch, so the page will
              // be larger than latched. Grow the latched footprint by the
              // evicted band so the re-open gate measures the page the
              // re-anchored fetch actually gets — a stale (too-small) footprint
              // would churn fetch/reject, or misclassify a now-larger page as
              // terminal. `store.getSnapshot()` is still pre-trim here: the
              // store swaps its state only after the reduce completes.
              //
              // 日本語
              // 再アンカーを伴うトリミングは、ラッチ済みの rejectedPage の大きさを無効にする:
              // デーモン（アンカーより前を、ディスクから返す）は次の取得で追い出された範囲を再送するので、
              // ページはラッチ時より大きくなる。追い出された分だけラッチの大きさを増やし、再オープン判定が
              // 再アンカー後の取得で実際に返るページを測るようにする — 古い（小さすぎる）値のままだと
              // 取得/拒否を繰り返したり、大きくなったページを誤って終端扱いしたりする。
              // ここではまだ `store.getSnapshot()` はトリミング前の状態: ストアは reduce が完了してから
              // 状態を差し替える。
              if (history.rejectedPage) {
                const preTrim = store.getSnapshot();
                const postTrimBlockCount =
                  detail.blockCount ?? preTrim.blocks.length;
                const postTrimRetainedBytes =
                  detail.retainedBytes ?? preTrim.retainedBytes;
                const oldestRecordId = detail.oldestRetainedRecordId;
                const restoredOlderAnchor =
                  detail.replacedReplay === true &&
                  oldestRecordId !== undefined &&
                  !preTrim.blocks.some((block) =>
                    block.sourceRecordIds?.includes(oldestRecordId),
                  );
                history.rejectedPage = restoredOlderAnchor
                  ? undefined
                  : {
                      blocks:
                        history.rejectedPage.blocks +
                        Math.max(0, preTrim.blocks.length - postTrimBlockCount),
                      bytes:
                        history.rejectedPage.bytes +
                        Math.max(
                          0,
                          preTrim.retainedBytes - postTrimRetainedBytes,
                        ),
                    };
              }
              // A live trim evicts oldest blocks that stay persisted
              // daemon-side, so there is now fetchable content older than the
              // re-set anchor. A session that loaded unlatched (hasMore=false,
              // capacityReached=false) must surface that affordance, or the
              // evicted band is unreachable until a reload. Mirror the replay
              // path's olderHistoryReachable gates.
              // ライブのトリミングで追い出される古いブロックはデーモン側に永続化されたままなので、
              // 再設定したアンカーより古い取得可能なコンテンツが存在する。ラッチ無しでロードされた
              // セッション（hasMore=false, capacityReached=false）はその導線を表示しなければならず、
              // そうしないと追い出された範囲はリロードするまで到達不能になる。リプレイ経路の
              // olderHistoryReachable 判定と同じ条件を使う。
              if (!history.capacityReached && !history.hasMore) {
                const features = sessionCapabilitiesRef.current?.features;
                const windowCaps = store.getSnapshot();
                const postTrimRetainedBytes =
                  detail.retainedBytes ?? windowCaps.retainedBytes;
                const byteCap =
                  detail.maxRetainedBytes ?? windowCaps.maxRetainedBytes;
                const olderHistoryReachable =
                  Array.isArray(features) &&
                  features.includes(SESSION_TRANSCRIPT_PAGINATION_FEATURE) &&
                  postTrimRetainedBytes < byteCap;
                if (olderHistoryReachable) {
                  history.hasMore = true;
                  setTranscriptHistoryState({
                    hasMore: true,
                    loading: false,
                    capacityReached: false,
                    paginationError: history.paginationError,
                  });
                }
              }
            } else {
              // Re-anchor uncomputable — no retained block carries a
              // recordId. The current anchor points at an evicted record the
              // exclusive pagination contract can never return again; fail
              // closed instead of offering an affordance that skips the
              // evicted band.
              // 再アンカーを計算できない — recordId を持つ保持ブロックが 1 つも無い。現在のアンカーは
              // 追い出されたレコードを指しており、アンカーを含まないページング仕様ではそれを二度と
              // 返せない。追い出された範囲を飛ばすような導線を出すのではなく、安全側に倒して閉じる
              // （fail closed）。
              history.beforeRecordId = undefined;
              history.cursor = undefined;
              if (history.hasMore) {
                history.hasMore = false;
                setTranscriptHistoryState({
                  hasMore: false,
                  loading: history.loading,
                  capacityReached: history.capacityReached,
                  paginationError: history.paginationError,
                });
              }
            }
          }
          // Oldest-first eviction can invalidate an in-flight page's anchor;
          // bump the generation so the stale page is dropped on resolve. A
          // rewind leaves the anchor band untouched, so in-flight pages stay
          // valid and must not be dropped.
          // 古い順の追い出しは取得中ページのアンカーを無効にしうるので、世代番号を進めて、
          // 古いページが解決時に捨てられるようにする。巻き戻しはアンカー範囲に触れないので、
          // 取得中のページは有効なままで、捨ててはならない。
          if (detail.evictedOldest !== false) {
            paginationGenerationRef.current += 1;
          }
          if (history.capacityReached) {
            // Eviction freed retention capacity, so the page rejected at the
            // latch may fit now — re-open the load-older affordance, but
            // only where the sibling paths would have offered it: the daemon
            // must support pagination and a positional anchor must exist.
            // 追い出しで保持容量が空いたので、ラッチ時に拒否されたページが今なら収まるかもしれない —
            // 「古い履歴を読む」導線を再オープンする。ただし他の経路が導線を出す場合に限る:
            // デーモンがページングに対応しており、位置を示すアンカーが存在すること。
            const features = sessionCapabilitiesRef.current?.features;
            const paginationSupported =
              Array.isArray(features) &&
              features.includes(SESSION_TRANSCRIPT_PAGINATION_FEATURE);
            const anchored =
              history.beforeRecordId !== undefined ||
              history.cursor !== undefined;
            if (!paginationSupported || !anchored) {
              return;
            }
            // Admission-headroom gate: only re-open when the rejected page
            // would actually be admitted now. A count trim restores the
            // window to exactly maxBlocks (zero headroom), so without this
            // check every live block during streaming would re-open the
            // latch into an immediate fetch/reject cycle. Caps are stable
            // across a trim; the snapshot only backs detail-field fallbacks.
            // 受け入れ余地（headroom）の判定: 拒否されたページが今なら実際に受け入れられる場合にだけ
            // 再オープンする。ブロック数トリミングはウィンドウをちょうど maxBlocks（余地ゼロ）に戻すので、
            // この判定が無いとストリーミング中のライブブロック 1 つごとにラッチが再オープンされ、
            // 即座に取得→拒否のサイクルに陥る。上限値はトリミングの前後で不変で、スナップショットは
            // detail のフィールドが無い場合のフォールバックにのみ使う。
            const windowCaps = store.getSnapshot();
            const postTrimBlockCount =
              detail.blockCount ?? windowCaps.blocks.length;
            const postTrimRetainedBytes =
              detail.retainedBytes ?? windowCaps.retainedBytes;
            const blockCap = detail.maxBlocks ?? windowCaps.maxBlocks;
            const byteCap =
              detail.maxRetainedBytes ?? windowCaps.maxRetainedBytes;
            const rejected = history.rejectedPage;
            // A footprint-less latch (replay saturation) re-opens only on
            // real count headroom: while the count window is saturated,
            // count admission rejects every page regardless of bytes.
            // 大きさの記録が無いラッチ（リプレイ飽和）は、ブロック数に本当に余地がある場合にのみ
            // 再オープンする: ブロック数ウィンドウが飽和している間は、バイト数に関係なく
            // ブロック数判定がすべてのページを拒否するため。
            const admissionHeadroom = rejected
              ? rejected.blocks + postTrimBlockCount <= blockCap &&
                rejected.bytes + postTrimRetainedBytes <= byteCap
              : postTrimBlockCount < blockCap;
            const reopenHistory = () => {
              history.rejectedPage = undefined;
              history.hasMore = true;
              history.capacityReached = false;
              setTranscriptHistoryState({
                hasMore: true,
                loading: false,
                capacityReached: false,
                paginationError: history.paginationError,
              });
            };
            if (admissionHeadroom) {
              reopenHistory();
              return;
            }
            if (!rejected || detail.evictedOldest !== false) return;
            const { beforeRecordId, cursor } = history;
            const generation = paginationGenerationRef.current;
            // Only the committed rewind snapshot knows which Mod logs survived.
            // どの Mod ログが生き残ったかは、確定した巻き戻し後のスナップショットにしか分からない。
            // 【補足】queueMicrotask で現在の reduce 完了後（ストア状態の差し替え後）に判定を遅延させる。
            // その間にセッションや世代番号が変わっていたら何もしない。
            queueMicrotask(() => {
              if (
                sessionRef.current !== activeSession ||
                transcriptHistoryRef.current !== history ||
                paginationGenerationRef.current !== generation ||
                history.rejectedPage !== rejected ||
                history.beforeRecordId !== beforeRecordId ||
                history.cursor !== cursor ||
                !history.capacityReached ||
                history.loading
              ) {
                return;
              }
              const current = store.getSnapshot();
              const { droppedModLogIds, remainingBlocks, remainingBytes } =
                reclaimModLogCapacity(
                  current,
                  current.blocks.length + rejected.blocks,
                  current.retainedBytes + rejected.bytes,
                  blockCap,
                );
              if (
                droppedModLogIds.size > 0 &&
                remainingBlocks <= blockCap &&
                remainingBytes <= byteCap
              ) {
                reopenHistory();
              }
            });
          }
        },
      }),
    [maxBlocks, maxRetainedBytes, subagentTranscriptMode],
  );
  // 【補足】ターン単位のナビゲーション（前/次のターンへジャンプ）用ストア。captureLiveBoundary は
  // 「今の transcript の最古位置（beforeRecordId）から永続履歴を辿れるか」と、
  // その判定がまだ有効かを確認する isCurrent() を返す。
  const turnNavigationStore = useMemo(
    () =>
      createDaemonTurnNavigationStore({
        captureLiveBoundary: () => {
          const history = transcriptHistoryRef.current;
          const owner = sessionRef.current;
          const generation = paginationGenerationRef.current;
          const beforeRecordId = history.beforeRecordId;
          const repair = liveJournalRepairRef.current;
          return {
            beforeRecordId,
            reachable:
              !!owner &&
              owner.sessionId === history.sessionId &&
              !!beforeRecordId &&
              !repair &&
              !history.loading &&
              (history.persistedReachable ?? history.hasMore),
            isCurrent: () =>
              sessionRef.current === owner &&
              transcriptHistoryRef.current === history &&
              history.beforeRecordId === beforeRecordId &&
              !history.loading &&
              paginationGenerationRef.current === generation &&
              liveJournalRepairRef.current === repair,
          };
        },
      }),
    [],
  );
  const eventStreamRef = useRef<
    | {
        sessionId: string;
        controller: AbortController;
        restartRequested: boolean;
      }
    | undefined
  >(undefined);
  const lastSessionIdRef = useRef<string | undefined>(undefined);
  const activePromptsRef = useRef<Map<string, ActivePrompt>>(new Map());
  const settledPromptsRef = useRef<Map<string, SettledPrompt>>(new Map());
  const locallyBoundPromptIdsRef = useRef<LocallyBoundPromptIds>(new Map());
  // Session whose locally bound prompts may have lost their terminal event
  // across an epoch reset. The fresh load decides whether they are still live.
  // エポックリセット（デーモン側のイベント列の世代切り替え）をまたいだため、ローカルでバインドした
  // プロンプトの終了イベントを取りこぼした可能性があるセッション。まだ実行中かどうかは
  // 新たなロード結果で判断する。
  const epochResetSessionIdRef = useRef<string | undefined>(undefined);
  const promptSettlementListenersRef = useRef<Set<DaemonPromptSettledListener>>(
    new Set(),
  );
  const publishedPromptSettlementsRef = useRef(new Set<string>());
  const subscribeToPromptSettlement =
    useCallback<DaemonPromptSettlementSubscribe>((listener) => {
      promptSettlementListenersRef.current.add(listener);
      return () => promptSettlementListenersRef.current.delete(listener);
    }, []);
  // 【補足】プロンプトの完了（settled）を購読者へ通知する。同じ sessionId+promptId は 1 回しか
  // 通知しない（重複防止）。リスナーは queueMicrotask で非同期に呼び、1 つのリスナーの例外が
  // 他へ波及しないよう try/catch で囲む。購読側は useDaemonPromptSettled（App.tsx 等）。
  const publishPromptSettlement = useCallback(
    (event: DaemonPromptSettledEvent) => {
      const key = getPromptSettledKey(event.sessionId, event.promptId);
      unbindPrompt(
        locallyBoundPromptIdsRef.current,
        event.sessionId,
        event.promptId,
      );
      if (publishedPromptSettlementsRef.current.has(key)) return false;
      publishedPromptSettlementsRef.current.add(key);
      const listeners = [...promptSettlementListenersRef.current];
      queueMicrotask(() => {
        for (const listener of listeners) {
          if (!promptSettlementListenersRef.current.has(listener)) continue;
          try {
            listener(event);
          } catch (error) {
            console.error(
              '[DaemonSessionProvider] prompt settlement listener failed',
              error,
            );
          }
        }
      });
      return true;
    },
    [],
  );
  const pendingSessionLoadRef = useRef<PendingSessionLoad | undefined>(
    undefined,
  );
  const pendingSessionLoadIdRef = useRef(0);
  const liveJournalRepairRef = useRef<LiveJournalRepairEpisode | undefined>(
    undefined,
  );
  const repairReloadRef = useRef<
    DaemonSessionActions['reloadSession'] | undefined
  >(undefined);
  const refreshModelsRef = useRef<
    DaemonSessionActions['refreshModels'] | undefined
  >(undefined);
  const tryLiveJournalRepairRef = useRef<(() => void) | undefined>(undefined);
  const passiveAssistantDoneTimerRef = useRef<
    ReturnType<typeof setTimeout> | undefined
  >(undefined);
  // Daemon-authoritative "a prompt is in flight" state for the connected
  // session, pushed in by the host from the workspace live-state poll via
  // `actions.setDaemonActivePrompt`. The owner lets a signal published during
  // session loading wait for that exact session without leaking to another.
  // 接続中セッションについて「プロンプトが実行中か」を示す、デーモンを正とする状態。ホストが
  // ワークスペースのライブ状態ポーリングから `actions.setDaemonActivePrompt` 経由で渡してくる。
  // 所有者（owner）情報により、セッションのロード中に届いたシグナルを別セッションへ漏らさず、
  // まさにそのセッションのロード完了まで待たせられる。
  const daemonActivePromptRef = useRef<DaemonActivePromptState | undefined>(
    undefined,
  );
  const heartbeatSupportedRef = useRef(false);
  const heartbeatFailureStateRef = useRef<HeartbeatFailureState>({
    consecutiveFailures: 0,
  });
  const manualSessionClearRef = useRef(false);
  const skipNextCleanupDetachSessionRef = useRef<
    DaemonSessionClient | undefined
  >(undefined);
  const contextErrorPreservedSessionRef = useRef<
    DaemonSessionClient | undefined
  >(undefined);
  const contextErrorPreservedProductContextRef = useRef<
    DaemonProductSessionContext | undefined
  >(undefined);
  const settledRestoredActivePromptSessionsRef = useRef<
    WeakSet<DaemonSessionClient>
  >(new WeakSet());
  const eventOptionsRef = useRef({ suppressOwnUserEcho, includeRawEvent });
  const reconnectConfigRef = useRef({ reconnectDelayMs, maxReconnectDelayMs });
  // Aborts the reconnect backoff wait so a caller can force an immediate SSE
  // rebuild (e.g. a prompt submitted while the stream is down).
  // 再接続のバックオフ待機を中断し、呼び出し側が SSE を即座に張り直せるようにする
  // （例: ストリームが切れている間にプロンプトが送信された場合）。
  const reconnectAbortRef = useRef<AbortController | undefined>(undefined);
  const loadWarningsRef = useRef(loadWarnings);
  const historyPageSizeRef = useRef(historyPageSize);
  const subagentTranscriptModeRef = useRef(subagentTranscriptMode);
  const clientIdRef = useRef<string | undefined>(getStableClientId(clientId));
  eventOptionsRef.current = { suppressOwnUserEcho, includeRawEvent };
  reconnectConfigRef.current = { reconnectDelayMs, maxReconnectDelayMs };
  loadWarningsRef.current = loadWarnings;
  historyPageSizeRef.current = historyPageSize;
  subagentTranscriptModeRef.current = subagentTranscriptMode;
  const modelServiceId = createSessionRequest?.modelServiceId;
  const sessionScope = createSessionRequest?.sessionScope;
  const createSessionRequestRef = useRef(createSessionRequest);
  createSessionRequestRef.current = createSessionRequest;
  const [promptStatus, setPromptStatus] = useState<DaemonPromptStatus>('idle');
  const promptStatusRef = useRef(promptStatus);
  promptStatusRef.current = promptStatus;
  // 【補足】以下の restore*/…Nonce 系 state は、セッションの「復元（load/resume）」「既存への
  // アタッチ」「新規作成」を要求するためのトリガー。nonce（使い捨ての番号）を増やすと
  // それを依存配列に持つ接続 effect が再実行され、接続処理がやり直される。
  const [restoreSessionId, setRestoreSessionId] = useState<string | undefined>(
    initialRestoreSessionId,
  );
  const [restoreSessionContext, setRestoreSessionContext] = useState<
    DaemonProductSessionContext | undefined
  >(resolvedSessionContext);
  const [restoreMode, setRestoreMode] = useState<'load' | 'resume'>('load');
  const [restoreSessionNonce, setRestoreSessionNonce] = useState(0);
  const [attachSessionNonce, setAttachSessionNonce] = useState(0);
  const [newSessionNonce, setNewSessionNonce] = useState(0);
  const [connection, setConnection] = useState<DaemonConnectionState>({
    capabilities: workspace?.capabilities,
    status: sessionContextResolutionError
      ? 'error'
      : autoConnect
        ? 'connecting'
        : 'idle',
    ...(initialRestoreSessionId ? { sessionId: initialRestoreSessionId } : {}),
    ...(resolvedSessionContext
      ? { sessionContext: resolvedSessionContext }
      : {}),
    ...(resolvedWorkspaceCwd ? { workspaceCwd: resolvedWorkspaceCwd } : {}),
    ...(sessionContextResolutionError
      ? { error: sessionContextResolutionError }
      : {}),
  });
  const turnNotifications = useTurnNotificationBinding(
    resolvedBaseUrl,
    connection,
  );
  const connectionRef = useRef(connection);
  connectionRef.current = connection;
  // 【補足】親の DaemonSessionProvider（SplitView 等で入れ子になる場合）が生成 UI のライフサイクルを
  // 提供していればそれを継承し、無ければ自前で作る。こうして同じデーモン・ワークスペースの
  // 複数ペイン間で、セッション削除などによる生成 UI の無効化通知を共有する。
  const inheritedGeneratedUi = useContext(GeneratedUiScopeContext);
  const ownGeneratedUiLifecycle = useMemo<GeneratedUiLifecycle>(() => {
    const listeners = new Set<(event: McpAppGeneratedUiInvalidation) => void>();
    const scopes = new Set<GeneratedUiScope>();
    const invalidate = (event: McpAppGeneratedUiInvalidation) => {
      for (const listener of listeners) listener(event);
    };
    return {
      subscribeInvalidation(listener) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      invalidate,
      registerScope(scope) {
        scopes.add(scope);
        return () => {
          scopes.delete(scope);
        };
      },
      captureSessionDeletion(owner, workspaceCwd) {
        const scopeIds = [...scopes]
          .filter(
            (scope) =>
              workspaceCwd !== undefined &&
              scope.workspaceCwd === workspaceCwd &&
              scope.baseUrl === owner.baseUrl &&
              scope.token === owner.token,
          )
          .map((scope) => scope.id);
        return (sessionIds) => {
          for (const scopeId of scopeIds) {
            for (const sessionId of sessionIds) {
              invalidate({ scopeId, sessionId, reason: 'deleted' });
            }
          }
        };
      },
    };
  }, []);
  const generatedUiLifecycle =
    inheritedGeneratedUi?.lifecycle ?? ownGeneratedUiLifecycle;
  const generatedUiProvider = useMemo(
    () => ({ resolvedBaseUrl, resolvedToken, resolvedWorkspaceCwd }),
    [resolvedBaseUrl, resolvedToken, resolvedWorkspaceCwd],
  );
  const generatedUiProviderRef = useRef(generatedUiProvider);
  generatedUiProviderRef.current = generatedUiProvider;
  const confirmedGeneratedUiWorkspace = useRef<
    | {
        provider: typeof generatedUiProvider;
        requestedCwd?: string;
        cwd: string;
      }
    | undefined
  >(undefined);
  const getConfirmedGeneratedUiWorkspace = useCallback(() => {
    const confirmed = confirmedGeneratedUiWorkspace.current;
    const provider = generatedUiProviderRef.current;
    return confirmed &&
      confirmed.provider.resolvedBaseUrl === provider.resolvedBaseUrl &&
      confirmed.provider.resolvedToken === provider.resolvedToken &&
      [
        confirmed.provider.resolvedWorkspaceCwd,
        confirmed.requestedCwd,
        confirmed.cwd,
      ].includes(provider.resolvedWorkspaceCwd)
      ? confirmed
      : undefined;
  }, []);
  const confirmedWorkspace = getConfirmedGeneratedUiWorkspace();
  const generatedUiWorkspaceCwd =
    confirmedWorkspace?.cwd ?? resolvedWorkspaceCwd ?? connection.workspaceCwd;
  const ownGeneratedUiScope = useMemo<GeneratedUiScope>(
    () => ({
      id: String(++nextGeneratedUiScopeId),
      baseUrl: resolvedBaseUrl,
      token: resolvedToken,
      workspaceCwd: generatedUiWorkspaceCwd,
    }),
    [generatedUiWorkspaceCwd, resolvedBaseUrl, resolvedToken],
  );
  const inheritedScope = inheritedGeneratedUi?.scope;
  const inheritedGeneratedUiScopeRef = useRef(inheritedScope);
  inheritedGeneratedUiScopeRef.current = inheritedScope;
  const generatedUiScope = findGeneratedUiScope(
    [inheritedScope, ownGeneratedUiScope],
    resolvedBaseUrl,
    resolvedToken,
    generatedUiWorkspaceCwd,
  )!;
  const generatedUiScopeRef = useRef(generatedUiScope);
  generatedUiScopeRef.current = generatedUiScope;
  const resolveGeneratedUiScope = useCallback(
    (cwd: string | undefined) => {
      const confirmed = getConfirmedGeneratedUiWorkspace();
      const provider = generatedUiProviderRef.current;
      return findGeneratedUiScope(
        [inheritedGeneratedUiScopeRef.current, generatedUiScopeRef.current],
        resolvedBaseUrl,
        resolvedToken,
        confirmed &&
          (confirmed.requestedCwd === cwd ||
            provider.resolvedWorkspaceCwd === cwd)
          ? confirmed.cwd
          : cwd,
      );
    },
    [getConfirmedGeneratedUiWorkspace, resolvedBaseUrl, resolvedToken],
  );
  const generatedUiSessionScopes = useRef(
    new WeakMap<DaemonSessionClient, string>(),
  );
  const generatedUiRevocations = useRef(
    new WeakMap<DaemonSessionClient, number>(),
  );
  useLayoutEffect(() => {
    if (generatedUiScope !== ownGeneratedUiScope) return;
    const unregister = generatedUiLifecycle.registerScope(generatedUiScope);
    return () => {
      unregister();
      generatedUiLifecycle.invalidate({
        scopeId: generatedUiScope.id,
        reason: 'scope-changed',
      });
    };
  }, [generatedUiLifecycle, generatedUiScope, ownGeneratedUiScope]);
  const invalidateGeneratedUi = useCallback(
    (
      owner: DaemonSessionClient,
      reason: McpAppGeneratedUiInvalidation['reason'],
      sessionId: string | null = owner.sessionId,
    ) => {
      const scopeId = generatedUiSessionScopes.current.get(owner);
      if (!scopeId) return;
      generatedUiLifecycle.invalidate({
        scopeId,
        ...(sessionId !== null ? { sessionId } : {}),
        reason,
      });
    },
    [generatedUiLifecycle],
  );
  const initialClientIdDependencyRef = useRef(clientId);
  const knownCapabilities =
    workspace?.capabilities ??
    sessionCapabilitiesRef.current ??
    connection.capabilities;
  const legacyClientIdDependency =
    knownCapabilities &&
    !knownCapabilities.features.includes(CLIENT_IDENTITY_FEATURE)
      ? clientId
      : initialClientIdDependencyRef.current;
  if (
    knownCapabilities &&
    !knownCapabilities.features.includes(CLIENT_IDENTITY_FEATURE) &&
    legacyClientIdDependency
  ) {
    clientIdRef.current = getStableClientId(legacyClientIdDependency);
  }
  // 【補足】React の setState は非同期（次のレンダーで反映）なので、同じ処理の中で直後に
  // connectionRef.current を読むコードのために、ref も同期的に更新する版の setter。
  const setConnectionSynchronous = useCallback(
    (update: SetStateAction<DaemonConnectionState>) => {
      const next =
        typeof update === 'function' ? update(connectionRef.current) : update;
      connectionRef.current = next;
      setConnection(update);
    },
    [],
  );
  useEffect(() => {
    if (!workspace?.capabilities) return;
    setConnection((current) =>
      current.capabilities === workspace.capabilities
        ? current
        : { ...current, capabilities: workspace.capabilities },
    );
  }, [workspace?.capabilities]);
  const noticeIdRef = useRef(0);
  const [notices, setNotices] = useState<DaemonSessionNotice[]>([]);
  // 【補足】画面上部などに出す通知（notice）を追加する。同じ id の通知は重複追加せず、
  // 保持数は最新 50 件まで（slice(-49) + 新規 1 件）。
  const addNotice = useCallback<AddDaemonSessionNotice>((input) => {
    const notice: DaemonSessionNotice = {
      ...input,
      id: input.id ?? `daemon-notice-${Date.now()}-${++noticeIdRef.current}`,
      createdAt: input.createdAt ?? Date.now(),
    };
    setNotices((current) =>
      current.some((existing) => existing.id === notice.id)
        ? current
        : [...current.slice(-49), notice],
    );
    return notice;
  }, []);
  const dismissNotice = useCallback((id: string) => {
    setNotices((current) => current.filter((notice) => notice.id !== id));
  }, []);
  const clearNotices = useCallback(() => {
    setNotices([]);
  }, []);
  const noticesValue = useMemo<SessionNoticesValue>(
    () => ({
      notices,
      dismissNotice,
      clearNotices,
    }),
    [clearNotices, dismissNotice, notices],
  );
  const [workspaceEventSignals, setWorkspaceEventSignals] =
    useState<DaemonWorkspaceEventSignals>(INITIAL_WORKSPACE_EVENT_SIGNALS);

  useEffect(() => {
    let observed = store.getBlockChangeSummary?.();
    const observe = () => {
      const next = store.getBlockChangeSummary?.();
      if (
        observed &&
        next &&
        observed.source === next.source &&
        observed.tailAppendBarrierRevision === next.tailAppendBarrierRevision
      ) {
        observed = next;
        return;
      }
      observed = next;
      turnNavigationStore.observeLiveBlocks(store.getSnapshot().blocks);
    };
    turnNavigationStore.observeLiveBlocks(store.getSnapshot().blocks);
    return store.subscribe(observe);
  }, [store, turnNavigationStore]);

  // 【補足】ターンナビゲーションで取得した過去イベント列を、現在の transcript とは独立した
  // 使い捨てストアで UI ブロックへ変換する。excludedRecordIds に含まれるレコード（既に表示中）は除外し、
  // 通知やログなどの副作用は抑止する（suppressSideEffects / suppressLog）。
  const materializeNavigationTranscriptEvents = useCallback(
    (
      events: readonly DaemonEvent[],
      nextBlockOrdinal: number,
      excludedRecordIds: ReadonlySet<string>,
    ) => {
      const activeSession = sessionRef.current;
      if (!activeSession) {
        throw new Error('Session changed before transcript materialization');
      }
      const isolatedStore = createDaemonTranscriptStore({
        nextOrdinal: nextBlockOrdinal,
        maxBlocks: Number.MAX_SAFE_INTEGER,
        maxRetainedBytes: Number.MAX_SAFE_INTEGER,
        retainSubagentBlocks: subagentTranscriptModeRef.current === 'full',
      });
      const replayOpts = {
        ...eventOptionsRef.current,
        suppressOwnUserEcho: false,
      };
      const uiEvents: DaemonUiEvent[] = [];
      const encounteredRecordIds = new Set<string>();
      const appendFreshEvent = (event: DaemonUiEvent) => {
        for (const recordId of event.sourceRecordIds ?? []) {
          encounteredRecordIds.add(recordId);
        }
        if (
          !event.sourceRecordIds?.some((recordId) =>
            excludedRecordIds.has(recordId),
          )
        ) {
          uiEvents.push(event);
        }
      };
      for (const event of events) {
        try {
          const normalized = filterDaemonUiEventsForTranscript(
            event,
            normalizeAndFilterEvent(
              event,
              activeSession.clientId,
              replayOpts,
              setConnection,
              { updateConnection: false, suppressLog: true },
            ),
            addNotice,
            dismissNotice,
            { hideHistoryTruncation: true, suppressSideEffects: true },
          );
          const projected =
            subagentTranscriptModeRef.current === 'summary'
              ? projectMainTranscriptEvents(normalized)
              : normalized;
          for (const uiEvent of projected) appendFreshEvent(uiEvent);
          if (event.type === 'turn_complete') {
            const stopReason =
              (event.data as DaemonTurnCompleteData | undefined)?.stopReason ??
              'end_turn';
            appendFreshEvent(assistantDoneFromTurnEvent(event, stopReason));
          } else if (event.type === 'turn_error') {
            appendFreshEvent(assistantDoneFromTurnEvent(event, 'error'));
          }
        } catch (error) {
          console.warn(
            '[DaemonSessionProvider] Skipped malformed navigation history event',
            error,
          );
        }
      }
      isolatedStore.dispatch(uiEvents);
      const state = isolatedStore.getSnapshot();
      return {
        blocks: state.blocks,
        nextBlockOrdinal: state.nextOrdinal,
        encounteredRecordIds: [...encounteredRecordIds],
      };
    },
    [addNotice, dismissNotice],
  );

  const turnNavigationSupported =
    knownCapabilities?.features.includes(SESSION_TURN_NAVIGATION_FEATURE) ??
    false;
  useEffect(() => {
    const activeSession = sessionRef.current;
    const connectedSession =
      connection.status === 'connected' &&
      activeSession?.sessionId === connection.sessionId
        ? activeSession
        : undefined;
    turnNavigationStore.configure({
      sessionId: connection.sessionId,
      supported: turnNavigationSupported,
      ...(connectedSession
        ? {
            client: {
              owner: connectedSession,
              getTurnIndexPage: (options) =>
                connectedSession.getTurnIndexPage(options),
              getTranscriptPage: (options) =>
                connectedSession.getTranscriptPage({
                  ...options,
                  ...(subagentTranscriptModeRef.current === 'summary'
                    ? { compactedReplayMode: 'summary' as const }
                    : {}),
                }),
              materializeTranscriptEvents:
                materializeNavigationTranscriptEvents,
            },
          }
        : {}),
    });
  }, [
    connection.sessionId,
    connection.status,
    materializeNavigationTranscriptEvents,
    turnNavigationStore,
    turnNavigationSupported,
  ]);
  const hasCurrentSessionActivePromptRef = useRef<() => boolean>(() => false);
  const settleCurrentSessionRestoredPromptRef = useRef<() => boolean>(
    () => false,
  );
  // Apply the buffered transcript batch from outside the connect closure. The
  // action layer must settle against a committed store, not one that is still
  // 16ms behind (#9487).
  // バッファ中の transcript バッチを、接続処理のクロージャの外から適用するための関数。
  // アクション層は 16ms 遅れたままのストアではなく、確定済みのストアに対して完了判定をする必要がある（#9487）。
  const flushCurrentTranscriptRef = useRef<() => void>(() => {});
  const mountedRef = useRef(false);

  // 【補足】アンマウント時の後始末: 保留中のセッションロードを AbortError で reject し、
  // 実行中の live-journal 修復を中断する。useEffect が返す関数はクリーンアップ（Java の close 相当）。
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      const pendingLoad = pendingSessionLoadRef.current;
      if (pendingLoad) {
        detachPendingRestoredSession(pendingLoad);
        if (pendingLoad.timeout !== undefined)
          clearTimeout(pendingLoad.timeout);
        pendingLoad.reject(
          new DOMException('Session provider unmounted', 'AbortError'),
        );
        pendingSessionLoadRef.current = undefined;
      }
      liveJournalRepairRef.current?.controller?.abort();
      liveJournalRepairRef.current = undefined;
      tryLiveJournalRepairRef.current = undefined;
    };
  }, []);

  const runtimeStoppedOwnerRef = useRef<string | undefined>(undefined);
  const sessionEffectContext = restoreSessionContext ?? resolvedSessionContext;

  // 【補足】ここからがメインの「接続 effect」。依存値（baseUrl、セッション文脈、restoreSessionId、
  // 各 nonce など）が変わるたびに、前回分をクリーンアップ（abort）して接続処理 run() をやり直す。
  // 内部の while ループが「可用性待ち → セッション取得/作成/ロード → SSE 購読 → エラー時は
  // バックオフして再試行」を disposed（effect 破棄）になるまで繰り返す。
  // runtimeStopOwner は、ランタイム停止を検知した同じ条件での再実行をスキップするための識別キー。
  useEffect(() => {
    if (!autoConnect) return undefined;
    const runtimeStopOwner = JSON.stringify([
      resolvedBaseUrl,
      sessionContextKey(sessionEffectContext),
      restoreSessionId,
      restoreSessionNonce,
      attachSessionNonce,
      newSessionNonce,
    ]);
    if (runtimeStoppedOwnerRef.current === runtimeStopOwner) return undefined;
    runtimeStoppedOwnerRef.current = undefined;
    if (
      connectionRef.current.runtimeStopped ||
      connectionRef.current.capacityRecovery
    ) {
      setConnectionSynchronous((current) => ({
        ...current,
        runtimeStopped: false,
        runtimeStopPersistenceUnconfirmed: false,
        capacityRecovery: undefined,
      }));
    }
    if (sessionContextResolutionError) {
      setConnectionSynchronous((current) => ({
        ...current,
        status: 'error',
        error: sessionContextResolutionError,
      }));
      return undefined;
    }
    if (sessionEffectContext) {
      activeSessionContextRef.current = sessionEffectContext;
    }
    if (!workspaceClientRef.current && !resolvedBaseUrl) {
      setConnection({
        status: 'error',
        error:
          'DaemonSessionProvider requires a baseUrl prop or an ancestor DaemonWorkspaceProvider.',
      });
      return undefined;
    }
    const abort = new AbortController();
    let disposed = false;
    const preservingTranscriptDuringLoad =
      restoreMode === 'load' &&
      restoreSessionId !== undefined &&
      restoreSessionId === sessionRef.current?.sessionId &&
      sessionRef.current === skipNextCleanupDetachSessionRef.current;
    const effectPendingSessionLoad = pendingSessionLoadRef.current;
    const adapterOwnedSessions = adapterOwnedSessionsRef.current;
    let runnerSession = sessionRef.current;
    let generatedUiSubscriptionOwner: DaemonSessionClient | undefined;
    let unsubscribeGeneratedUiRevocation: (() => void) | undefined;

    // ── Batched transcript dispatch ────────────────────────────────
    // The live SSE loop dispatches transcript events through this batcher
    // instead of one `store.dispatch` per event. Each dispatch costs O(B) in
    // the reducer (block-array copy in `takeBlocksOwnership` + freeze), so a
    // burst of E buffered events draining at once — e.g. the stream catching
    // up when the tab returns from being hidden — is O(E×B) and can freeze the
    // main thread for minutes on a large transcript. Coalescing into one
    // dispatch per macrotask makes a burst O(B) once.
    //
    // The flush MUST be a macrotask (setTimeout), not a microtask: `for await`
    // drains already-buffered events back-to-back via microtasks, so a
    // microtask flush would run between every event and never coalesce. A
    // macrotask only runs once the generator blocks on a genuinely new network
    // event. Holding the batch for one frame also coalesces steady streaming:
    // copying a 50k-block immutable snapshot once per token otherwise consumes
    // the main thread before the render throttle can help. Control and terminal
    // paths call flushTranscriptSync below, so ordering and completion are not
    // delayed by the window.
    //
    // 日本語（── transcript のバッチ化ディスパッチ ──）
    // ライブの SSE ループは、イベントごとに `store.dispatch` を呼ぶ代わりに、このバッチャーを通して
    // transcript イベントを流す。1 回の dispatch は reducer 内で O(B)（`takeBlocksOwnership` での
    // ブロック配列コピー + freeze）かかるため、バッファされた E 個のイベントが一気に流れる
    // バースト（例: タブが非表示から戻ってストリームが追いつくとき）は O(E×B) となり、大きな
    // transcript ではメインスレッドが数分固まりうる。マクロタスク 1 回につき dispatch 1 回に
    // まとめることで、バーストは 1 回の O(B) で済む。
    //
    // フラッシュは必ずマクロタスク（setTimeout）でなければならず、マイクロタスクではいけない:
    // `for await` はバッファ済みイベントをマイクロタスクで連続処理するので、マイクロタスクでの
    // フラッシュはイベントごとに走ってしまい、まとめられない。マクロタスクはジェネレーターが
    // 本当に新しいネットワークイベントを待ってブロックしたときに初めて実行される。バッチを 1 フレーム
    // 保持することで定常的なストリーミングもまとめられる: そうしないと 5 万ブロックの不変
    // スナップショットをトークンごとにコピーすることになり、描画の間引きが効く前にメインスレッドを
    // 使い切ってしまう。制御系や終端系の処理は下の flushTranscriptSync を呼ぶので、順序や完了判定が
    // この待ち時間で遅れることはない。
    // 【補足】マクロタスク/マイクロタスク: JavaScript のイベントループでは、Promise の継続
    // （マイクロタスク）が現在のタスク直後にすべて処理され、setTimeout（マクロタスク）はその後になる。
    let pendingTranscriptEvents: DaemonUiEvent[] = [];
    let transcriptFlushTimer: ReturnType<typeof setTimeout> | undefined;
    const runTranscriptFlush = (force = false) => {
      transcriptFlushTimer = undefined;
      if (pendingTranscriptEvents.length === 0) return;
      if (
        !force &&
        runnerSession !== undefined &&
        sessionRef.current !== runnerSession
      ) {
        pendingTranscriptEvents = [];
        return;
      }
      const batch = pendingTranscriptEvents;
      pendingTranscriptEvents = [];
      // Swallow a reducer throw (log it) so it cannot escape as an uncaught
      // timer error or — via flushTranscriptSync — abort the catch block's
      // error recovery and the unmount cleanup.
      // reducer の例外は握りつぶして（ログだけ出して）、タイマー上の未捕捉エラーとして漏れたり、
      // flushTranscriptSync 経由で catch ブロックのエラー回復やアンマウント時の後始末を
      // 中断させたりしないようにする。
      try {
        store.dispatch(batch);
      } catch (error) {
        console.error(
          '[DaemonSessionProvider] batched transcript dispatch failed',
          { eventCount: batch.length, error },
        );
      }
    };
    const cancelTranscriptFlush = () => {
      if (transcriptFlushTimer === undefined) return;
      clearTimeout(transcriptFlushTimer);
      transcriptFlushTimer = undefined;
    };
    const enqueueTranscriptEvents = (events: DaemonUiEvent[]) => {
      if (events.length === 0) return;
      for (const event of events) pendingTranscriptEvents.push(event);
      if (transcriptFlushTimer === undefined) {
        transcriptFlushTimer = setTimeout(
          runTranscriptFlush,
          TRANSCRIPT_DISPATCH_BATCH_MS,
        );
      }
    };
    // Apply buffered transcript events immediately. Called before any control
    // interaction that reads the store or dispatches a control event, so the
    // buffered content stays correctly ordered ahead of it.
    // バッファ中の transcript イベントを即座に適用する。ストアを読む、または制御イベントを
    // dispatch する処理の前に呼ばれ、バッファ中の内容がそれより前に正しい順序で並ぶようにする。
    const flushTranscriptSync = () => {
      cancelTranscriptFlush();
      runTranscriptFlush(true);
    };
    flushCurrentTranscriptRef.current = flushTranscriptSync;
    const dispatchTranscriptNow = (events: DaemonUiEvent | DaemonUiEvent[]) => {
      flushTranscriptSync();
      store.dispatch(events);
    };
    // Drop buffered events. Used before `store.reset()`: pending events belong
    // to the epoch the reset is discarding, so flushing them would be wrong.
    // バッファ中のイベントを破棄する。`store.reset()` の前に使う: 保留中のイベントはリセットで
    // 捨てるエポック（世代）に属するので、フラッシュするのは誤り。
    const clearPendingTranscriptEvents = () => {
      cancelTranscriptFlush();
      pendingTranscriptEvents = [];
    };
    // 【補足】live-journal 修復を試みる。条件（修復対象があり未試行、ターン終了を観測済み、
    // ロード中でない、同じセッション、実行中プロンプトが無い）がすべて揃ったときだけ、
    // メモリ上のリプレイ（replaySource: 'memory'）からセッションを再ロードする。失敗時は警告通知を出す。
    const tryLiveJournalRepair = () => {
      if (disposed || abort.signal.aborted) return;
      const repair = liveJournalRepairRef.current;
      if (
        !repair ||
        repair.attempted ||
        !repair.terminalSeen ||
        pendingSessionLoadRef.current ||
        transcriptHistoryRef.current.loading ||
        sessionRef.current?.sessionId !== repair.sessionId ||
        hasCurrentSessionActivePromptRef.current()
      ) {
        return;
      }
      const reload = repairReloadRef.current;
      if (!reload) return;
      repair.attempted = true;
      const controller = new AbortController();
      repair.controller = controller;
      void reload(controller.signal, { replaySource: 'memory' }).catch(
        (error: unknown) => {
          if (liveJournalRepairRef.current !== repair) return;
          addNotice({
            id: `daemon.live_journal_repair.failed:${repair.target.signature}`,
            severity: 'warning',
            category: 'connection',
            operation: 'load_session',
            code: 'daemon.live_journal_repair.failed',
            message:
              'Could not restore the complete turn. The retained replay remains visible.',
            debugMessage:
              error instanceof Error ? error.message : String(error),
            recoverable: true,
          });
          liveJournalRepairRef.current = undefined;
        },
      );
    };
    tryLiveJournalRepairRef.current = tryLiveJournalRepair;

    const run = async () => {
      // Let StrictMode discard its first effect before starting a session load.
      // セッションのロードを始める前に、StrictMode が最初の effect を破棄できるようにする。
      // 【補足】React の StrictMode（開発時）は effect を「実行→即クリーンアップ→再実行」する。
      // 1 tick 待つことで、最初の実行が disposed になっていれば何もせずに抜けられる。
      if (!runnerSession) {
        await Promise.resolve();
        if (disposed) return;
      }
      const client = resolveSessionClient();
      const restoreStandaloneSession = async (
        id: string,
        request: RestoreStandaloneSessionRequest,
        requestClientId: string | undefined,
        resume = false,
      ) => {
        const adapter = sessionAdapterRef.current;
        if (!adapter) {
          const restore = resume
            ? DaemonSessionClient.resumeStandalone
            : DaemonSessionClient.loadStandalone;
          return restore(client, id, request, requestClientId);
        }
        const loaded = await adapter.load(
          client,
          id,
          request,
          requestClientId,
          DaemonSessionClient,
        );
        adapterOwnedSessions.add(loaded);
        await loaded.hydrateReplaySnapshot(abort.signal);
        return loaded;
      };
      let session: DaemonSessionClient | undefined;
      let capabilities:
        | Awaited<ReturnType<DaemonClient['capabilities']>>
        | undefined;
      let reconnectSessionId = restoreSessionId;
      let shouldCreateFreshSession =
        !manualSessionClearRef.current &&
        !restoreSessionId &&
        newSessionNonce > 0;
      let reconnectAttempt = 0;
      let retryablePayloadTooLargeAttempts = 0;
      let nextSseConnectReason: DaemonSseConnectReason | undefined;
      let resyncSnapshotPending = false;
      let skipMetadataRefresh = false;
      let standaloneCreateAttempted = false;
      let productContextFailure = false;
      let hasCurrentSessionActivePrompt = () => false;
      const getDaemonActivePrompt = (
        target: { workspaceCwd?: string; sessionId?: string } | undefined,
      ): boolean | undefined => {
        const state = daemonActivePromptRef.current;
        return state?.sessionId !== undefined &&
          target !== undefined &&
          state?.workspaceCwd === target.workspaceCwd &&
          state.sessionId === target.sessionId
          ? state.active
          : undefined;
      };
      // The one gate every non-terminal path asks before settling the pane to
      // idle. A settle is safe only when no prompt this browser is tracking is
      // still running AND the daemon is not reporting the turn in flight;
      // otherwise a transport hiccup or a quiet stretch inside a long tool call
      // reads as "turn finished" (#9487). Terminal events (turn_complete,
      // turn_error, prompt.cancelled) and lifecycle transitions do not ask —
      // they settle unconditionally, which is what makes them terminal.
      //
      // 日本語
      // 終端でないすべての経路が、ペインを idle に落ち着かせる前に問い合わせる唯一のゲート。
      // idle にしてよいのは、このブラウザが追跡しているプロンプトがどれも実行中でなく、かつ
      // デーモンもターン実行中と報告していない場合だけ。そうでないと、通信の一時的な乱れや長い
      // ツール呼び出し中の静かな時間が「ターン終了」と誤読される（#9487）。終端イベント
      // （turn_complete, turn_error, prompt.cancelled）やライフサイクル遷移はこれを問い合わせず
      // 無条件に確定させる — それこそが「終端」である理由。
      const maySettleToIdle = (
        target = session ?? sessionRef.current ?? connectionRef.current,
      ) => {
        const pendingLoad = pendingSessionLoadRef.current;
        if (
          pendingLoad?.reconcilePromptActivity &&
          pendingLoad.sessionId === target?.sessionId &&
          (pendingLoad.sessionContext?.kind !== 'workspace' ||
            pendingLoad.sessionContext.cwd === target?.workspaceCwd)
        ) {
          return false;
        }
        if (
          hasCurrentSessionActivePrompt() ||
          connectionRef.current.backgroundTurn
        )
          return false;
        if (getDaemonActivePrompt(target) === true) {
          // The counterpart to the settle breadcrumb in the action layer:
          // "the pane has said working for 40 minutes" is otherwise
          // indistinguishable from a genuinely long silent tool call.
          // アクション層の settle 用パンくずログ（breadcrumb）と対になるもの: これが無いと
          // 「ペインが 40 分間『作業中』のまま」が、本当に長く静かなツール呼び出しと区別できない。
          console.debug(
            '[DaemonSessionProvider] settle skipped: daemon reports the prompt in flight',
          );
          return false;
        }
        return true;
      };
      if (
        !restoreSessionId &&
        !reconnectSessionId &&
        !shouldCreateFreshSession &&
        (connectionRef.current.standaloneSession?.creationRecovery ||
          (manualSessionClearRef.current &&
            connectionRef.current.status === 'error'))
      ) {
        return;
      }
      // Set when the user explicitly deletes the session (server
      // publishes session_closed with reason 'client_close').
      // Reconnecting would auto-create a new session, undoing the
      // user's delete. Other session_closed reasons (idle_timeout,
      // last_client_detached) fall through to normal reconnect.
      // ユーザーが明示的にセッションを削除したとき（サーバーが reason 'client_close' の
      // session_closed を発行）に立てる。再接続すると新しいセッションを自動作成してしまい、
      // ユーザーの削除を取り消すことになるため。その他の session_closed の理由
      // （idle_timeout, last_client_detached）は通常の再接続に進む。
      let userDeletedSession = false;
      let workspaceRuntimeStopped = false;
      let stopPersistenceUnconfirmed = false;

      // 【補足】接続のメインループ。1 周 = 「接続試行 1 回」。エラー時は catch 側でバックオフ待ちを
      // してから次の周へ進み、effect 破棄（disposed）または中断（abort）で終了する。
      // まずデーモンが利用可能（availability）になるまで待つ。
      while (!disposed && !abort.signal.aborted) {
        try {
          if (availabilityRef.current) {
            await availabilityRef.current.waitUntilAvailable(abort.signal);
          }
        } catch {
          return;
        }
        if (disposed || abort.signal.aborted) return;
        const availabilityGeneration = availabilityRef.current?.getGeneration();
        const skipMetadataRefreshThisIteration = skipMetadataRefresh;
        skipMetadataRefresh = false;
        let loadingRequestedSession = false;
        let generatedUiRestoreTarget:
          | { scopeId: string; sessionId: string }
          | undefined;
        let eventStream:
          | {
              sessionId: string;
              controller: AbortController;
              restartRequested: boolean;
            }
          | undefined;
        let removeProviderAbortListener: (() => void) | undefined;
        let configStreamOwner: DaemonSessionClient | undefined;
        const clearEventStream = () => {
          removeProviderAbortListener?.();
          removeProviderAbortListener = undefined;
          if (eventStream && eventStreamRef.current === eventStream) {
            const owner = configStreamOwner;
            if (owner && sessionRef.current === owner) {
              resetSessionConfigSync(sessionConfigGenerationRef.current, owner);
              setConnection((current) =>
                sessionRef.current === owner
                  ? {
                      ...current,
                      workflowModeStatus: 'syncing',
                      workflowModePending: false,
                    }
                  : current,
              );
            }
            eventStreamRef.current = undefined;
          }
        };
        try {
          // ── SSE Reconnection Strategy ────────────────────────────────
          //
          // Two reconnection paths depending on whether `session` survived
          // the previous iteration's error handler:
          //
          // PATH A — Incremental (session preserved, retriable errors):
          //   `session` is non-null → skip this entire `if (!session)` block
          //   → go straight to `activeSession.events()` which sends
          //   `Last-Event-ID` → daemon serves only missed events →
          //   store.dispatch() appends to existing blocks. No reset, no
          //   load(), minimal re-render.
          //
          // PATH B — Snapshot reload (session cleared, terminal/auth errors,
          //   ring eviction):
          //   `session` is null → enter this block → DaemonSessionClient
          //   .load() fetches compactedReplay + liveJournal → deferred
          //   store.reset() + store.dispatch(replayEvents) rebuilds the
          //   current bounded replay window in a single synchronous batch.
          //
          // The `needsStoreReset` flag defers store.reset() to avoid an
          // intermediate empty-blocks state that causes virtualizer
          // removeChild errors (see replay injection section below).
          // ─────────────────────────────────────────────────────────────
          //
          // 日本語（── SSE 再接続の戦略 ──）
          // 前回の周のエラーハンドラーで `session` が生き残ったかどうかで、再接続経路は 2 つある:
          //
          // 経路 A — 差分（session 保持、再試行可能なエラー）:
          //   `session` が非 null → この `if (!session)` ブロック全体をスキップ
          //   → 直接 `activeSession.events()` へ進み `Last-Event-ID` を送る → デーモンは取りこぼした
          //   イベントだけを返す → store.dispatch() で既存ブロックに追記。リセットも load() も無く、
          //   再描画は最小限。
          //
          // 経路 B — スナップショット再ロード（session クリア、終端/認証エラー、リングバッファからの追い出し）:
          //   `session` が null → このブロックに入る → DaemonSessionClient.load() が
          //   compactedReplay + liveJournal を取得 → 遅延した store.reset() + store.dispatch(replayEvents)
          //   で、現在の上限付きリプレイウィンドウを 1 回の同期バッチで再構築する。
          //
          // `needsStoreReset` フラグは store.reset() を遅延させ、仮想スクロール（virtualizer）の
          // removeChild エラーを起こす「ブロックが一時的に空」という中間状態を避ける
          // （下のリプレイ注入セクションを参照）。
          let isSameSessionReconnect = false;
          let shouldInjectReplaySnapshot = false;
          let needsStoreReset = false;
          let attachedExistingSession = false;
          // Only populated when this attempt (re)loads the session: a reused
          // session object carries the snapshot from its original load, whose
          // usage may be older than the in-memory count.
          // この試行でセッションを（再）ロードした場合にのみ設定される: 再利用したセッション
          // オブジェクトは元のロード時のスナップショットを持っており、その使用量はメモリ上の
          // カウントより古い可能性がある。
          let replayTokenUsage: DaemonConnectionState['tokenUsage'];
          let replayTokenCount: number | undefined;
          let repairingEpisode: LiveJournalRepairEpisode | undefined;
          let repairSuffix: LiveJournalRepairSuffix | undefined;
          if (!session) {
            const existingSession = sessionRef.current;
            const reusingContextErrorSession =
              existingSession !== undefined &&
              existingSession === contextErrorPreservedSessionRef.current &&
              restoreSessionId === existingSession.sessionId &&
              sessionContextKey(sessionEffectContext) ===
                sessionContextKey(
                  contextErrorPreservedProductContextRef.current,
                );
            if (
              existingSession &&
              ((!restoreSessionId &&
                !reconnectSessionId &&
                !shouldCreateFreshSession) ||
                reusingContextErrorSession)
            ) {
              session = existingSession;
              reconnectSessionId = existingSession.sessionId;
              lastSessionIdRef.current = existingSession.sessionId;
              attachedExistingSession = true;
              if (reusingContextErrorSession) {
                contextErrorPreservedSessionRef.current = undefined;
                contextErrorPreservedProductContextRef.current = undefined;
              }
            }
          }
          // 【補足】ここから経路 B: capabilities を取得し、セッション文脈（workspace / live / standalone）
          // に応じて対象ワークスペースを決め、セッションの作成・アタッチ・ロードを行う。
          if (!session) {
            if (!preservingTranscriptDuringLoad) {
              setConnection((current) => ({
                ...current,
                status: 'connecting',
                error: undefined,
                errorStatus: resolveConnectionErrorStatus(
                  undefined,
                  current.errorStatus,
                ),
              }));
            }
            const getWorkspaceCapabilities =
              workspaceGetCapabilitiesRef.current;
            const caps =
              workspaceCapabilitiesRef.current ??
              (getWorkspaceCapabilities
                ? await getWorkspaceCapabilities()
                : await client.capabilities());
            if (disposed || abort.signal.aborted) return;
            capabilities = caps;
            sessionCapabilitiesRef.current = caps;
            const historyPaginationSupported =
              Array.isArray(caps.features) &&
              caps.features.includes(SESSION_TRANSCRIPT_PAGINATION_FEATURE);
            heartbeatSupportedRef.current =
              Array.isArray(caps.features) &&
              caps.features.includes('client_heartbeat');
            const legacyWorkspaceCwd =
              resolvedWorkspaceCwdRef.current ?? caps.workspaceCwd;
            const effectSessionContext =
              restoreSessionContext ??
              resolvedSessionContextRef.current ??
              (legacyWorkspaceCwd
                ? {
                    kind: 'workspace' as const,
                    cwd: legacyWorkspaceCwd,
                  }
                : undefined);
            let effectWorkspaceCwd: string | undefined;
            if (effectSessionContext?.kind === 'workspace') {
              effectWorkspaceCwd = effectSessionContext.cwd;
            } else if (effectSessionContext?.kind === 'live') {
              try {
                effectWorkspaceCwd = resolveLiveSessionWorkspaceCwd(caps);
              } catch (error) {
                productContextFailure = true;
                throw error;
              }
            }
            const workspaceScoped =
              effectSessionContext?.kind === 'workspace' ||
              effectSessionContext === undefined;
            activeSessionContextRef.current = effectSessionContext;
            activeWorkspaceCwdRef.current = effectWorkspaceCwd;
            const capabilityFeatures = Array.isArray(caps.features)
              ? caps.features
              : [];
            const canPreheatPrimaryWorkspace =
              workspaceScoped &&
              effectWorkspaceCwd === caps.workspaceCwd &&
              capabilityFeatures.includes(WORKSPACE_ACP_PREHEAT_FEATURE);
            const canReadPrimaryAcpStatus =
              canPreheatPrimaryWorkspace &&
              capabilityFeatures.includes(WORKSPACE_ACP_STATUS_FEATURE);
            const canUseSkillsConfigRuntime =
              workspaceScoped &&
              effectWorkspaceCwd !== undefined &&
              capabilityFeatures.includes(
                WORKSPACE_SKILLS_CONFIG_RUNTIME_FEATURE,
              );
            const skillsRuntimeClient =
              canUseSkillsConfigRuntime && effectWorkspaceCwd
                ? client.workspaceByCwd(effectWorkspaceCwd)
                : undefined;
            if (
              (shouldDeferInitialSessionCreation ||
                manualSessionClearRef.current) &&
              !restoreSessionId &&
              !reconnectSessionId &&
              !shouldCreateFreshSession
            ) {
              // 【補足】「遅延接続（deferred connect）」分岐: まだセッションを作らず、最初のプロンプト
              // 送信までに必要なメタ情報（モデル一覧、スキル、git ブランチ等）だけを取得して
              // status を 'connected' にする。セッションを作らないのは、空セッションの乱造を避けるため。
              if (!workspaceScoped) {
                let standaloneOptions:
                  | DaemonStandaloneSessionOptions
                  | undefined;
                if (
                  effectSessionContext?.kind === 'standalone' &&
                  capabilityFeatures.includes(
                    STANDALONE_SESSION_OPTIONS_CAPABILITY,
                  )
                ) {
                  try {
                    standaloneOptions =
                      await client.getStandaloneSessionOptions();
                  } catch (error) {
                    console.warn(
                      '[DaemonSessionProvider] standalone session options failed in deferred connect:',
                      error,
                    );
                  }
                }
                if (disposed || abort.signal.aborted) return;
                const providerModelStatus =
                  mapProviderStatus(standaloneOptions);
                // The options request can outlive a first-prompt create: the
                // composer does not block while this branch is still
                // connecting, so the session may already be attached by the
                // time the response lands. Never publish over it.
                // オプション取得リクエストは、最初のプロンプトによるセッション作成より長引くことがある:
                // この分岐が接続中でも入力欄（composer）はブロックしないので、応答が届く頃には既に
                // セッションがアタッチされているかもしれない。その状態を決して上書きしない。
                setConnection((current) =>
                  current.status === 'error' || current.sessionId
                    ? current
                    : {
                        ...clearNonWorkspaceSessionState(current),
                        status: 'connected',
                        sessionContext: effectSessionContext,
                        workspaceCwd: undefined,
                        standaloneSession: undefined,
                        gitBranch: undefined,
                        gitStatus: undefined,
                        commands: undefined,
                        skills: undefined,
                        models: standaloneOptions
                          ? providerModelStatus.models
                          : undefined,
                        currentModel: providerModelStatus.currentModel,
                        currentMode: providerModelStatus.currentMode,
                        contextWindow: providerModelStatus.contextWindow,
                        providers: undefined,
                        capabilities: caps,
                        error: undefined,
                        errorStatus: undefined,
                      },
                );
                return;
              }
              // Fetch skills alongside providers so skill-backed slash
              // commands (e.g. /review) can autocomplete before the first
              // prompt. Both are session-less workspace queries; the
              // session-scoped supported-commands snapshot (which also carries
              // custom/MCP/workflow commands) still lands once the first prompt
              // creates a session.
              // プロバイダーと並行してスキルも取得し、スキルに基づくスラッシュコマンド（例: /review）が
              // 最初のプロンプト前から補完できるようにする。どちらもセッション不要のワークスペース問い合わせ。
              // セッション単位のサポートコマンド一覧（カスタム/MCP/ワークフローのコマンドも含む）は、
              // 最初のプロンプトでセッションが作られた時点で届く。
              // 【補足】Promise.allSettled は一部が失敗しても全結果（fulfilled/rejected）を返す。
              // Promise.all と違い 1 つの失敗で全体が reject されないので、取得できた情報だけで表示できる。
              const [providerResult, skillsResult, acpStatusResult, gitResult] =
                await Promise.allSettled([
                  client.workspaceProviders(),
                  prefetchSkills
                    ? skillsRuntimeClient
                      ? skillsRuntimeClient.workspaceConfigSkills()
                      : client.workspaceSkills()
                    : Promise.resolve(undefined),
                  prefetchSkills &&
                  !canUseSkillsConfigRuntime &&
                  canReadPrimaryAcpStatus
                    ? client.workspaceAcpStatus()
                    : Promise.resolve(undefined),
                  prefetchGitBranch
                    ? effectWorkspaceCwd
                      ? client.workspaceByCwd(effectWorkspaceCwd).workspaceGit()
                      : client.workspaceGit()
                    : Promise.resolve(undefined),
                ]);
              if (providerResult.status === 'rejected') {
                console.warn(
                  '[DaemonSessionProvider] workspaceProviders failed in deferred connect:',
                  providerResult.reason,
                );
              }
              if (skillsResult.status === 'rejected') {
                console.warn(
                  '[DaemonSessionProvider] workspaceSkills failed in deferred connect:',
                  skillsResult.reason,
                );
              }
              if (
                canReadPrimaryAcpStatus &&
                acpStatusResult.status === 'rejected'
              ) {
                console.warn(
                  '[DaemonSessionProvider] workspaceAcpStatus failed in deferred connect:',
                  acpStatusResult.reason,
                );
              }
              const providers =
                providerResult.status === 'fulfilled'
                  ? providerResult.value
                  : undefined;
              const providerModelStatus = mapProviderStatus(providers);
              const {
                commands: deferredSkillCommands,
                skills: deferredSkills,
              } = mapWorkspaceSkills(
                skillsResult.status === 'fulfilled'
                  ? skillsResult.value
                  : undefined,
              );
              const preserveClearedSessionCommands =
                connectionRef.current.workspaceCwd === effectWorkspaceCwd &&
                (skillsResult.status === 'rejected' ||
                  (manualSessionClearRef.current &&
                    deferredSkillCommands.length === 0));
              setConnection((current) => ({
                ...current,
                status: 'connected',
                sessionContext: effectSessionContext,
                workspaceCwd: effectWorkspaceCwd,
                standaloneSession: undefined,
                gitBranch:
                  !prefetchGitBranch &&
                  current.workspaceCwd === effectWorkspaceCwd
                    ? current.gitBranch
                    : gitResult.status === 'fulfilled'
                      ? (gitResult.value?.branch ?? undefined)
                      : undefined,
                models: providerModelStatus.models,
                currentModel: providerModelStatus.currentModel,
                currentMode: providerModelStatus.currentMode,
                contextWindow: providerModelStatus.contextWindow,
                providers,
                capabilities: caps,
                commands: preserveClearedSessionCommands
                  ? current.commands
                  : !prefetchSkills || skillsResult.status === 'rejected'
                    ? undefined
                    : deferredSkillCommands,
                skills: preserveClearedSessionCommands
                  ? current.skills
                  : !prefetchSkills || skillsResult.status === 'rejected'
                    ? undefined
                    : deferredSkills,
              }));
              // 【補足】スキル一覧の確定版をバックグラウンドで取り直す（await しない fire-and-forget）。
              // 新しいデーモンはスキル用ランタイムを用意してから読み直し、古いデーモンは
              // ACP ワーカーを事前起動（preheat）してから読み直す。セッションが既にできていれば反映しない。
              if (prefetchSkills && skillsRuntimeClient) {
                void (async () => {
                  try {
                    const runtime = await skillsRuntimeClient.ensureRuntime();
                    const refreshed = await loadReadyWorkspaceSkills(
                      skillsRuntimeClient,
                      runtime,
                      () =>
                        disposed ||
                        abort.signal.aborted ||
                        connectionRef.current.sessionId !== undefined,
                    );
                    if (!refreshed) return;
                    const { commands, skills: refreshedSkills } =
                      mapWorkspaceSkills(refreshed);
                    setConnection((current) =>
                      current.sessionId
                        ? current
                        : { ...current, commands, skills: refreshedSkills },
                    );
                  } catch (error) {
                    console.warn(
                      '[DaemonSessionProvider] workspace Skills runtime preparation failed:',
                      error,
                    );
                  }
                })();
              } else if (
                prefetchSkills &&
                canPreheatPrimaryWorkspace &&
                !(
                  acpStatusResult.status === 'fulfilled' &&
                  acpStatusResult.value?.channelLive === true
                ) &&
                !workspaceAcpPreheatInFlightRef.current
              ) {
                workspaceAcpPreheatInFlightRef.current = true;
                void (async () => {
                  try {
                    const preheat = await client.workspaceAcpPreheat(5_000);
                    if (
                      disposed ||
                      abort.signal.aborted ||
                      !preheat.ready ||
                      connectionRef.current.sessionId
                    ) {
                      return;
                    }
                    const refreshed = await client.workspaceSkills();
                    if (
                      disposed ||
                      abort.signal.aborted ||
                      connectionRef.current.sessionId
                    ) {
                      return;
                    }
                    const { commands, skills } = mapWorkspaceSkills(refreshed);
                    setConnection((current) =>
                      current.sessionId
                        ? current
                        : { ...current, commands, skills },
                    );
                  } catch (error) {
                    console.warn(
                      '[DaemonSessionProvider] ACP preheat for workspace skills failed:',
                      error,
                    );
                  } finally {
                    workspaceAcpPreheatInFlightRef.current = false;
                  }
                })();
              }
              return;
            }
            const targetSessionId = restoreSessionId ?? reconnectSessionId;
            const requestClientId = legacyClientIdDependency
              ? clientIdRef.current
              : getStableClientId(undefined, targetSessionId);
            const legacyClientRebind =
              targetSessionId !== undefined &&
              targetSessionId === connectionRef.current.sessionId &&
              connectionRef.current.clientId !== undefined &&
              requestClientId !== connectionRef.current.clientId;
            const shouldResumeRequestedSession =
              Boolean(restoreSessionId) &&
              restoreMode === 'resume' &&
              !legacyClientRebind;
            loadingRequestedSession = Boolean(restoreSessionId);
            if (targetSessionId && !preservingTranscriptDuringLoad) {
              setConnection((current) => ({
                ...current,
                sessionId: targetSessionId,
                error: undefined,
                errorStatus: undefined,
                missingSession: false,
                sessionArchived: undefined,
                loadingTranscript: true,
              }));
            }
            const currentPendingLoad = pendingSessionLoadRef.current;
            const attemptedLoad =
              currentPendingLoad !== undefined &&
              currentPendingLoad.sessionId === targetSessionId &&
              restoreSessionContextMatches(
                currentPendingLoad.sessionContext,
                effectSessionContext,
              )
                ? currentPendingLoad
                : undefined;
            const restoreRequestTimeoutMs =
              attemptedLoad?.requestTimeoutMs ??
              resolveSessionRestoreTimeouts(capabilities).requestTimeoutMs;
            const restoreRequest = {
              timeoutMs: restoreRequestTimeoutMs,
              // Workspace restores only: the standalone request type omits
              // source attribution, and the daemon applies it solely when the
              // restored session has none persisted (legacy upgrade path).
              // ワークスペースの復元時のみ: standalone のリクエスト型には発生源（source）の帰属情報が無く、
              // デーモンは復元したセッションに永続化された値が無い場合（旧形式からの移行経路）にだけ適用する。
              ...(effectSessionContext?.kind !== 'standalone' &&
              sessionSourceTypeRef.current !== undefined
                ? { sourceType: sessionSourceTypeRef.current }
                : {}),
              ...(!shouldResumeRequestedSession &&
              subagentTranscriptModeRef.current === 'summary'
                ? {
                    liveReplayMode: 'summary' as const,
                    compactedReplayMode: 'summary' as const,
                  }
                : {}),
              ...(historyPaginationSupported &&
              (!restoreSessionId || restoreMode === 'load') &&
              attemptedLoad?.replaySource !== 'memory' &&
              historyPageSizeRef.current !== undefined
                ? { historyPageSize: historyPageSizeRef.current }
                : {}),
            };
            let nextSession: DaemonSessionClient;
            const suppliedSession =
              restoreSessionId &&
              effectSessionContext?.kind !== 'standalone' &&
              !shouldResumeRequestedSession
                ? takePendingRestoredSession(attemptedLoad)
                : undefined;
            if (targetSessionId && effectSessionContext?.kind === 'workspace') {
              const scope = resolveGeneratedUiScope(effectWorkspaceCwd);
              if (scope) {
                generatedUiRestoreTarget = {
                  scopeId: scope.id,
                  sessionId: targetSessionId,
                };
              }
            }
            // 【補足】セッション取得の分岐:
            //   1. restoreSessionId あり → standalone 復元 / resume（実行中を再開）/ 事前ロード済みを使用 / load
            //   2. reconnectSessionId あり（再接続）→ load
            //   3. standalone 文脈 → 新規 standalone セッション作成
            //   4. それ以外（workspace）→ createOrAttach（既存があればアタッチ、なければ作成）
            if (restoreSessionId) {
              if (effectSessionContext?.kind === 'standalone') {
                nextSession = await restoreStandaloneSession(
                  restoreSessionId,
                  restoreRequest,
                  requestClientId,
                  shouldResumeRequestedSession,
                );
              } else if (shouldResumeRequestedSession) {
                nextSession = await DaemonSessionClient.resume(
                  client,
                  restoreSessionId,
                  {
                    ...restoreRequest,
                    workspaceCwd: effectWorkspaceCwd,
                  },
                  requestClientId,
                );
              } else if (suppliedSession) {
                nextSession = suppliedSession;
              } else {
                nextSession = await DaemonSessionClient.load(
                  client,
                  restoreSessionId,
                  {
                    ...restoreRequest,
                    workspaceCwd: effectWorkspaceCwd,
                  },
                  requestClientId,
                );
              }
            } else if (reconnectSessionId) {
              nextSession =
                effectSessionContext?.kind === 'standalone'
                  ? await restoreStandaloneSession(
                      reconnectSessionId,
                      restoreRequest,
                      requestClientId,
                    )
                  : await DaemonSessionClient.load(
                      client,
                      reconnectSessionId,
                      {
                        ...restoreRequest,
                        workspaceCwd: effectWorkspaceCwd,
                      },
                      requestClientId,
                    );
            } else if (effectSessionContext?.kind === 'standalone') {
              standaloneCreateAttempted = true;
              const createOptions: CreateStandaloneSessionOptions = {
                ...(modelServiceId !== undefined ? { modelServiceId } : {}),
                ...(createSessionRequestRef.current?.approvalMode !== undefined
                  ? {
                      approvalMode: resolveStandaloneApprovalMode(
                        createSessionRequestRef.current.approvalMode,
                      ),
                    }
                  : {}),
              };
              const adapter = sessionAdapterRef.current;
              nextSession = adapter
                ? await adapter.create(
                    client,
                    createOptions,
                    DaemonSessionClient,
                  )
                : await DaemonSessionClient.createStandalone(
                    client,
                    createOptions,
                  );
              if (adapter) adapterOwnedSessions.add(nextSession);
              standaloneCreateAttempted = false;
            } else {
              if (effectSessionContext?.kind === 'live') {
                productContextFailure = true;
                throw new Error('Live session context does not support create');
              }
              nextSession = await DaemonSessionClient.createOrAttach(
                client,
                {
                  ...(modelServiceId !== undefined ? { modelServiceId } : {}),
                  ...(shouldCreateFreshSession
                    ? { sessionScope: 'thread' as const }
                    : sessionScope !== undefined
                      ? { sessionScope }
                      : {}),
                  workspaceCwd: effectWorkspaceCwd,
                },
                requestClientId,
              );
            }
            loadingRequestedSession = false;
            if (!legacyClientIdDependency && nextSession.clientId) {
              clientIdRef.current = nextSession.clientId;
              persistStableClientId(
                nextSession.clientId,
                nextSession.sessionId,
              );
            }
            if (disposed || abort.signal.aborted) {
              const detachPromise = adapterOwnedSessions.has(nextSession)
                ? nextSession.detach()
                : detachDaemonClient({
                    baseUrl: resolvedBaseUrl!,
                    token: resolvedToken,
                    sessionId: nextSession.sessionId,
                    clientId: nextSession.clientId,
                  });
              void detachPromise.catch((err) =>
                console.warn('[DaemonSessionProvider] detach failed:', err),
              );
              return;
            }
            // A tail refresh may finish after the reader leaves the bottom or
            // after its action times out. Undo that new attachment and keep the
            // old session rather than committing a now-unwanted snapshot.
            // 末尾の再読み込み（tail refresh）は、読者が最下部から離れた後や、そのアクションが
            // タイムアウトした後に完了することがある。その場合は新しいアタッチを取り消し、
            // もう不要になったスナップショットを確定させずに古いセッションを維持する。
            if (
              preservingTranscriptDuringLoad &&
              attemptedLoad?.sessionId === nextSession.sessionId &&
              (attemptedLoad.signal?.aborted ||
                pendingSessionLoadRef.current !== attemptedLoad)
            ) {
              const previousSession = sessionRef.current;
              if (nextSession !== previousSession) {
                await nextSession.detach().catch((error: unknown) => {
                  console.warn(
                    '[DaemonSessionProvider] detach cancelled reload failed:',
                    error,
                  );
                });
              }
              if (pendingSessionLoadRef.current === attemptedLoad) {
                pendingSessionLoadRef.current = undefined;
                if (attemptedLoad.timeout !== undefined) {
                  clearTimeout(attemptedLoad.timeout);
                }
                attemptedLoad.reject(
                  new DOMException('Session load cancelled', 'AbortError'),
                );
              }
              if (skipNextCleanupDetachSessionRef.current === previousSession) {
                skipNextCleanupDetachSessionRef.current = undefined;
              }
              loadingRequestedSession = false;
              if (previousSession?.sessionId === nextSession.sessionId) {
                session = previousSession;
                reconnectSessionId = previousSession.sessionId;
                reconnectAttempt = 0;
                skipMetadataRefresh = true;
                continue;
              }
              return;
            }
            if (
              attemptedLoad?.reconcilePromptActivity &&
              getDaemonActivePrompt(nextSession) !== false
            ) {
              daemonActivePromptRef.current = undefined;
            }
            // 【補足】live-journal 修復のための再ロード（replaySource: 'memory'）の場合、新しいリプレイに
            // 対象ターンが完全に含まれているか（suffix）を確認する。含まれていない・劣化している場合は
            // 新しいアタッチを破棄して修復失敗として reject し、元のセッションに戻る。
            if (attemptedLoad?.replaySource === 'memory') {
              const episode = liveJournalRepairRef.current;
              const freshReplayEvents = [
                ...nextSession.replaySnapshot.compactedReplay,
                ...nextSession.replaySnapshot.liveJournal,
              ];
              const suffix = episode
                ? findLiveJournalRepairSuffix(
                    freshReplayEvents,
                    episode.target.promptId,
                  )
                : undefined;
              if (
                !episode ||
                episode.sessionId !== nextSession.sessionId ||
                nextSession.replayDegraded === true ||
                !suffix
              ) {
                const previousSession = sessionRef.current;
                if (nextSession !== previousSession) {
                  await nextSession.detach().catch((error: unknown) => {
                    console.warn(
                      '[DaemonSessionProvider] detach rejected repair load failed:',
                      error,
                    );
                  });
                }
                if (pendingSessionLoadRef.current === attemptedLoad) {
                  pendingSessionLoadRef.current = undefined;
                  if (attemptedLoad.timeout !== undefined) {
                    clearTimeout(attemptedLoad.timeout);
                  }
                  attemptedLoad.reject(
                    new Error(
                      nextSession.replayDegraded === true
                        ? 'Fresh replay is degraded'
                        : 'Fresh replay does not contain the complete target turn',
                    ),
                  );
                }
                if (
                  skipNextCleanupDetachSessionRef.current === previousSession
                ) {
                  skipNextCleanupDetachSessionRef.current = undefined;
                }
                if (previousSession?.sessionId === nextSession.sessionId) {
                  session = previousSession;
                  reconnectSessionId = previousSession.sessionId;
                  reconnectAttempt = 0;
                  skipMetadataRefresh = true;
                  continue;
                }
                return;
              }
              repairingEpisode = episode;
              repairSuffix = suffix;
            }
            const previousSessionId = lastSessionIdRef.current;
            if (previousSessionId !== nextSession.sessionId) {
              clearNotices();
            }
            // Commit the load-embedded artifact snapshot in its own render
            // before the replay injects, so the session-level header entry
            // paints ahead of the conversation body. Only the artifact fields
            // are touched; catchingUp and the rest of the connection state are
            // left to the existing replay/attach logic below.
            // ロード結果に埋め込まれた成果物（artifact）スナップショットを、リプレイ注入より前に
            // 独立したレンダーで確定させ、セッション単位のヘッダー項目が会話本体より先に描画される
            // ようにする。触るのは成果物関連のフィールドだけで、catchingUp など他の接続状態は
            // 下の既存のリプレイ/アタッチ処理に任せる。
            // 【補足】flushSync は React に state 更新を即座に（同期的に）描画させる API。
            if (nextSession.restoredArtifacts !== undefined) {
              flushSync(() => {
                setConnection((current) => ({
                  ...current,
                  sessionId: nextSession.sessionId,
                  restoredArtifacts: nextSession.restoredArtifacts,
                  restoredArtifactsSessionId: nextSession.sessionId,
                  // Authoritative data landed; the click-time hint is retired.
                  // 正式なデータが届いたので、クリック時に入れておいた仮の件数ヒントは破棄する。
                  artifactCountHint: undefined,
                  artifactCountHintSessionId: undefined,
                }));
              });
            }
            // Defer store.reset() until right before replay dispatch
            // (after the await below) so that reset + dispatch share a
            // single queueMicrotask notification. Without deferral, the
            // microtask fires during the await and React sees an
            // intermediate empty-blocks state, which causes removeChild
            // errors in the virtualizer.
            // store.reset() をリプレイの dispatch 直前（下の await の後）まで遅らせ、reset と dispatch が
            // 1 回の queueMicrotask 通知を共有するようにする。遅らせないと await の間にマイクロタスクが
            // 発火し、React が「ブロックが一時的に空」という中間状態を見て、仮想スクロールで
            // removeChild エラーが起きる。
            if (
              previousSessionId !== undefined &&
              nextSession.sessionId !== previousSessionId
            ) {
              setPromptStatus('idle');
              clearPassiveAssistantDoneTimer(passiveAssistantDoneTimerRef);
              // Do not reset daemonActivePromptRef here: the bridge may have
              // already published authority for the target while it was
              // loading. Owner matching below prevents the previous session's
              // value from leaking into the new one (#9487).
              // ここで daemonActivePromptRef をリセットしてはいけない: ブリッジがロード中に対象セッション
              // についての正の情報を既に発行しているかもしれない。下の所有者照合により、前のセッションの
              // 値が新しいセッションに漏れることは防がれる（#9487）。
              needsStoreReset = true;
            } else if (previousSessionId !== undefined) {
              const replaySnapshotEventCount =
                nextSession.replaySnapshot.compactedReplay.length +
                nextSession.replaySnapshot.liveJournal.length;
              if (replaySnapshotEventCount > 0 || resyncSnapshotPending) {
                // Rebuilding the transcript store is not a turn boundary. The
                // episode-start updater below can only preserve a state this
                // reset has not already flattened, so an observer pane whose
                // ring-evicted reload carries a replay snapshot would lose the
                // indicator for the rest of the turn (#9487).
                // transcript ストアの再構築はターンの境界ではない。下のエピソード開始時の更新処理は、
                // このリセットがまだ平坦化していない状態しか保持できないので、リング（ring buffer）から
                // 追い出されて再ロードした観察側ペインがリプレイスナップショットを持っていると、
                // ターンの残りの間インジケーターが消えてしまう（#9487）。
                if (maySettleToIdle(nextSession)) setPromptStatus('idle');
                clearPassiveAssistantDoneTimer(passiveAssistantDoneTimerRef);
                needsStoreReset = true;
              } else {
                store.dispatch({
                  type: 'assistant.done',
                  reason: 'reconnected',
                });
                if (store.getSnapshot().awaitingResync) {
                  store.clearAwaitingResync();
                }
              }
            }
            resyncSnapshotPending = false;
            isSameSessionReconnect =
              previousSessionId !== undefined &&
              previousSessionId === nextSession.sessionId;
            shouldInjectReplaySnapshot =
              nextSession.replaySnapshot.compactedReplay.length > 0 ||
              nextSession.replaySnapshot.liveJournal.length > 0;
            const replayEvents = [
              ...nextSession.replaySnapshot.compactedReplay,
              ...nextSession.replaySnapshot.liveJournal,
            ];
            replayTokenUsage = getReplayTokenUsage(replayEvents);
            replayTokenCount = getTokenCountFromUsage(replayTokenUsage);
            session = nextSession;
            reconnectSessionId = session.sessionId;
            shouldCreateFreshSession = false;
            lastSessionIdRef.current = session.sessionId;
            sessionRef.current = session;
          }

          // 【補足】ここから経路 A/B 共通: activeSession（この周で使うセッション）の文脈を確定し、
          // 生成 UI のスコープ登録、プロンプト状態の復元、リプレイ注入、SSE 購読へと進む。
          const activeSession = session;
          const activeStandaloneState = getStandaloneConnectionState(
            activeSession.session,
          );
          const activeProductSessionContext =
            activeStandaloneState !== undefined ||
            isStandaloneDaemonSession(activeSession.session) ||
            activeSessionContextRef.current?.kind === 'standalone'
              ? ({ kind: 'standalone' } as const)
              : activeSessionContextRef.current?.kind === 'live'
                ? activeSessionContextRef.current
                : daemonClientSessionContext(activeSession);
          if (!activeProductSessionContext) {
            throw new Error(
              'The session did not identify its workspace or standalone context',
            );
          }
          turnNotifications.remember(
            activeSession,
            activeProductSessionContext,
          );
          turnNotifications.activate(activeSession);
          const activeWorkspaceScoped =
            activeProductSessionContext.kind === 'workspace';
          if (activeWorkspaceScoped) {
            confirmedGeneratedUiWorkspace.current = {
              provider: generatedUiProviderRef.current,
              requestedCwd: activeWorkspaceCwdRef.current,
              cwd: activeProductSessionContext.cwd,
            };
          }
          // Buffered SSE events can arrive before the connected render binds
          // this session. Never assign a different workspace's current scope.
          // バッファされた SSE イベントは、接続済みのレンダーがこのセッションをバインドする前に届くことがある。
          // 別のワークスペースの現在スコープを決して割り当てないこと。
          if (
            activeWorkspaceScoped &&
            !generatedUiSessionScopes.current.has(activeSession)
          ) {
            const scope = resolveGeneratedUiScope(activeSession.workspaceCwd);
            if (scope) {
              generatedUiSessionScopes.current.set(activeSession, scope.id);
            }
          }
          if (generatedUiSubscriptionOwner !== activeSession) {
            unsubscribeGeneratedUiRevocation?.();
            generatedUiSubscriptionOwner = activeSession;
            unsubscribeGeneratedUiRevocation =
              activeSession.subscribeGeneratedUiRevocation?.((revision) => {
                const scope = resolveGeneratedUiScope(
                  activeSession.workspaceCwd,
                );
                if (
                  disposed ||
                  abort.signal.aborted ||
                  !activeWorkspaceScoped ||
                  sessionRef.current !== activeSession ||
                  !scope ||
                  generatedUiSessionScopes.current.get(activeSession) !==
                    scope.id ||
                  (generatedUiRevocations.current.get(activeSession) ?? 0) >=
                    revision
                )
                  return;
                generatedUiRevocations.current.set(activeSession, revision);
                invalidateGeneratedUi(activeSession, 'policy', null);
              });
          }
          if (runnerSession !== activeSession) {
            setConnectionSynchronous((current) => ({
              ...current,
              backgroundTurn:
                current.sessionId === activeSession.sessionId &&
                current.finishedBackgroundTurnId ===
                  activeSession.backgroundTurn?.turnId
                  ? undefined
                  : activeSession.backgroundTurn,
              backgroundTurnObservedAt: performance.now(),
              finishedBackgroundTurnId:
                current.sessionId === activeSession.sessionId
                  ? activeSession.backgroundTurn
                    ? current.finishedBackgroundTurnId
                    : (current.backgroundTurn?.turnId ??
                      current.finishedBackgroundTurnId)
                  : undefined,
            }));
          }
          runnerSession = activeSession;
          // Prompt activity is session state returned by /load. Surface it
          // immediately so a refreshed page shows the running state without
          // waiting for auxiliary data such as providers, commands, or context.
          //
          // `activePromptsRef` only tracks prompts submitted by this browser
          // instance. After a page refresh, `/load` can attach to a daemon
          // session whose prompt is still running, but there is no local
          // controller/promise to put in `activePromptsRef`. Keep that restored
          // live state separately so `session.replay_complete` (history caught
          // up) does not get mistaken for `turn_complete` (prompt finished).
          //
          // 日本語
          // プロンプトの実行状態は /load が返すセッション状態である。プロバイダー・コマンド・
          // コンテキストなどの付随データを待たずに即座に反映し、リロード後のページがすぐに
          // 実行中表示になるようにする。
          //
          // `activePromptsRef` はこのブラウザインスタンスが送信したプロンプトしか追跡しない。
          // ページをリロードした後、`/load` はプロンプトがまだ実行中のデーモンセッションにアタッチ
          // することがあるが、`activePromptsRef` に入れるローカルのコントローラー/Promise は無い。
          // その復元された実行中状態を別に保持し、`session.replay_complete`（履歴の追いつき完了）を
          // `turn_complete`（プロンプト完了）と取り違えないようにする。
          const daemonActivePrompt = getDaemonActivePrompt(activeSession);
          if (daemonActivePrompt === false) {
            settledRestoredActivePromptSessionsRef.current.add(activeSession);
          }
          const restoredActivePromptSettled =
            settledRestoredActivePromptSessionsRef.current.has(activeSession);
          let restoredActivePrompt =
            activeSession.hasActivePrompt === true &&
            !restoredActivePromptSettled;
          const settleRestoredActivePrompt = () => {
            // `hasActivePrompt` is a load/resume snapshot on this session client.
            // Once a terminal event consumes it, keep it consumed across SSE
            // reconnects for the same client; later prompts from this page are
            // still tracked independently in activePromptsRef.
            // `hasActivePrompt` はこのセッションクライアント上の load/resume 時点のスナップショット。
            // 一度終端イベントで消費したら、同じクライアントでの SSE 再接続をまたいでも消費済みのままにする。
            // このページから後で送るプロンプトは activePromptsRef で別途追跡される。
            if (!restoredActivePrompt) return false;
            settledRestoredActivePromptSessionsRef.current.add(activeSession);
            restoredActivePrompt = false;
            return true;
          };
          const hasSessionActivePrompt = () =>
            restoredActivePrompt ||
            hasLocallySubmittedPrompt(
              activePromptsRef.current,
              activeSession.sessionId,
            );
          hasCurrentSessionActivePrompt = hasSessionActivePrompt;
          hasCurrentSessionActivePromptRef.current = hasSessionActivePrompt;
          settleCurrentSessionRestoredPromptRef.current =
            settleRestoredActivePrompt;
          setPromptStatus((current) =>
            hasSessionActivePrompt()
              ? 'streaming'
              : // A Last-Event-ID resume on the same session is not a turn
                // boundary. `hasSessionActivePrompt()` only knows about
                // prompts this browser submitted plus the one-shot /load
                // snapshot, so for an observer pane it reads false mid-turn
                // and would reset a running turn to idle. Keep whatever the
                // stream already established while the daemon still reports
                // the prompt in flight (#9487).
                // 同じセッションでの Last-Event-ID による再開はターンの境界ではない。
                // `hasSessionActivePrompt()` が知っているのはこのブラウザが送ったプロンプトと
                // 1 回限りの /load スナップショットだけなので、観察側ペインではターン途中でも false になり、
                // 実行中のターンを idle に戻してしまう。デーモンがまだ実行中と報告している間は、
                // ストリームが既に確立した状態を維持する（#9487）。
                daemonActivePrompt === true && current !== 'idle'
                ? current
                : 'idle',
          );

          const pendingLoad = pendingSessionLoadRef.current;
          const pendingLoadToResolve =
            pendingLoad?.sessionId === activeSession.sessionId &&
            restoreSessionContextMatches(
              pendingLoad.sessionContext,
              activeSessionContextRef.current,
            )
              ? pendingLoad
              : undefined;
          activeSessionContextRef.current = activeProductSessionContext;

          // Feed replay snapshot (compacted history + live journal) into
          // the store before starting the SSE loop. The SSE stream begins
          // from lastEventId, so only post-snapshot events are delivered.
          //
          // This runs before the providers/commands/context fetches below:
          // the snapshot is already in hand, so the transcript paints one
          // metadata round-trip earlier (visible on high-latency mobile).
          //
          // The deferred store.reset() runs here — in the same synchronous
          // block as store.dispatch() — so the queueMicrotask notification
          // only fires once with the fully-populated state.
          //
          // 日本語
          // SSE ループを始める前に、リプレイスナップショット（コンパクト化された履歴 + live journal）を
          // ストアに流し込む。SSE ストリームは lastEventId から始まるので、スナップショット以降の
          // イベントだけが配信される。
          //
          // これは下のプロバイダー/コマンド/コンテキスト取得より前に実行する: スナップショットは既に
          // 手元にあるので、transcript がメタデータ往復 1 回分早く描画される（遅延の大きいモバイルで体感できる）。
          //
          // 遅延させた store.reset() はここで — store.dispatch() と同じ同期ブロック内で — 実行されるので、
          // queueMicrotask による通知は完全に埋まった状態で 1 回だけ発火する。
          const {
            compactedReplay,
            liveJournal,
            lifecycleReplay,
            lifecycleReplayIncomplete,
          } = activeSession.replaySnapshot;
          const replayEvents = [...compactedReplay, ...liveJournal];
          trajectoryLiveStore.begin(activeSession, {
            sessionId: activeSession.sessionId,
            scope: sessionContextKey(activeProductSessionContext),
            epoch: activeSession.eventEpoch,
            lastEventId: activeSession.lastEventId,
            events: lifecycleReplay
              ? [...replayEvents, ...lifecycleReplay]
              : replayEvents,
            incomplete:
              lifecycleReplayIncomplete === true ||
              (historyPageSizeRef.current !== undefined &&
                lifecycleReplay === undefined) ||
              activeSession.replayDegraded === true ||
              activeSession.replayPartial === true ||
              activeSession.historyHasMore === true ||
              !activeSession.replaySnapshotComplete,
          });
          const markerStillVisible =
            repairingEpisode?.markerBlockId !== undefined &&
            store
              .getSnapshot()
              .blocks.some(
                (block) => block.id === repairingEpisode?.markerBlockId,
              );
          // Prefer a recordId carried by an actual `session_update` in the
          // retained window; fall back to the `history_truncated` marker's
          // stamped anchor only when no session_update has one. The marker
          // sits at position 0, so a single `.find()` would let its (more
          // recent) anchor win over earlier session_update recordIds still
          // in the window, causing `beforeRecordId` to re-fetch records
          // the client already displays. Last resort: the daemon's
          // `historyAnchorRecordId` — the latest recordId it read from the
          // persisted transcript — which covers live sessions whose
          // in-flight turn capped the journal before any turn boundary
          // (no recordId anywhere in the retained window or marker).
          //
          // 日本語
          // 保持ウィンドウ内の実際の `session_update` が持つ recordId を優先し、どの session_update にも
          // 無い場合に限り `history_truncated` マーカーに付けられたアンカーにフォールバックする。
          // マーカーは位置 0 にあるので、単純な `.find()` だとその（より新しい）アンカーが、ウィンドウ内に
          // まだある前方の session_update の recordId に勝ってしまい、`beforeRecordId` がクライアントで
          // 既に表示中のレコードを再取得してしまう。最後の手段はデーモンの `historyAnchorRecordId`
          // （永続 transcript から読んだ最新の recordId）で、ターン境界より前に進行中ターンが journal の
          // 上限に達したライブセッション（保持ウィンドウにもマーカーにも recordId が無い）をカバーする。
          const firstPersistedRecordId =
            replayEvents
              .filter((e) => e.type === 'session_update')
              .map(getPersistedReplayRecordId)
              // 【補足】`(recordId): recordId is string => ...` は型述語（type predicate）付きの関数で、
              // find の結果型を string | undefined から string に絞り込む（Java には無い TS の型ガード）。
              .find((recordId): recordId is string => recordId !== undefined) ??
            replayEvents
              .filter((e) => e.type === 'history_truncated')
              .map(getPersistedReplayRecordId)
              .find((recordId): recordId is string => recordId !== undefined) ??
            activeSession.historyAnchorRecordId;
          const replayHistoryWasTruncated = replayEvents.some(
            hasFullTranscriptBeforeReplay,
          );
          const historyHasMore = repairingEpisode
            ? transcriptHistoryRef.current.hasMore
            : Array.isArray(capabilities?.features) &&
              capabilities.features.includes(
                SESSION_TRANSCRIPT_PAGINATION_FEATURE,
              ) &&
              (activeSession.historyHasMore || replayHistoryWasTruncated) &&
              firstPersistedRecordId !== undefined;
          const replayInjected =
            shouldInjectReplaySnapshot && replayEvents.length > 0;
          // After the snapshot is consumed the replay-derived inputs above
          // (firstPersistedRecordId, replayHistoryWasTruncated) recompute
          // empty on delta-resume reconnects; keep the history state that
          // the original injection initialized instead of clobbering it.
          // スナップショットを消費した後は、上のリプレイ由来の値（firstPersistedRecordId,
          // replayHistoryWasTruncated）は差分再開（delta-resume）の再接続時に空として再計算される。
          // 元の注入時に初期化した履歴状態を上書きせずに維持する。
          if (
            !repairingEpisode &&
            (replayInjected ||
              transcriptHistoryRef.current.sessionId !==
                activeSession.sessionId)
          ) {
            transcriptHistoryRef.current = {
              sessionId: activeSession.sessionId,
              ...(firstPersistedRecordId !== undefined
                ? { beforeRecordId: firstPersistedRecordId }
                : {}),
              hasMore: historyHasMore,
              persistedReachable: historyHasMore,
              loading: false,
              capacityReached: false,
              paginationError: false,
            };
            setTranscriptHistoryState({
              hasMore: historyHasMore,
              loading: false,
              capacityReached: false,
              paginationError: false,
            });
          } else if (
            repairingEpisode &&
            !markerStillVisible &&
            firstPersistedRecordId !== undefined
          ) {
            transcriptHistoryRef.current.beforeRecordId =
              firstPersistedRecordId;
            transcriptHistoryRef.current.cursor = undefined;
          }
          if (needsStoreReset && !replayInjected) {
            // Reset needed but no replay data (e.g. fresh session) — reset
            // immediately since there is no dispatch to batch with.
            // リセットは必要だがリプレイデータが無い（例: 新規セッション）— まとめる dispatch が無いので
            // 即座にリセットする。
            store.reset();
          }
          // 【補足】リプレイ注入の本体:
          //   1. 各リプレイイベントを normalizeAndFilterEvent → filterDaemonUiEventsForTranscript で UI イベント化
          //   2. turn_complete / turn_error には assistant.done を補う
          //   3. 必要なら新しい replayStore で丸ごと再構築し store.reset(replayState) で差し替え
          //      （不要なら既存ストアに追記 dispatch）
          //   4. 容量超過ならページング状態（capacityReached / アンカー）を調整
          //   5. 終端イベントに対応するプロンプト完了を通知し、スナップショットを解放
          if (replayInjected) {
            const replayOpts = {
              ...eventOptionsRef.current,
              suppressOwnUserEcho: false,
            };
            const sourceEvents =
              repairingEpisode && repairSuffix && markerStillVisible
                ? repairSuffix.events
                : replayEvents;
            const replayTarget = findLiveJournalRepairTarget(
              activeSession.sessionId,
              liveJournal,
              activeSession.lastEventId,
              activeSession.replayDegraded,
            );
            const markerIndex = replayTarget
              ? sourceEvents.indexOf(replayTarget.marker)
              : -1;
            const notificationReplayEvents: DaemonEvent[] = [];
            const eventGroups: Array<{
              transcript: DaemonUiEvent[];
              sideEffects: DaemonUiEvent[];
            }> = [];
            for (const replayEvent of sourceEvents) {
              const isNewRepairEvent =
                repairingEpisode !== undefined &&
                replayEvent.id !== undefined &&
                !repairingEpisode.observedSnapshotEventIds.has(
                  replayEvent.id,
                ) &&
                !(
                  replayEvent.id > repairingEpisode.snapshotLastEventId &&
                  replayEvent.id <= repairingEpisode.lastObservedEventId
                );
              try {
                const replayUiEvents = normalizeAndFilterEvent(
                  replayEvent,
                  activeSession.clientId,
                  replayOpts,
                  setConnection,
                  {
                    updateConnection:
                      repairingEpisode !== undefined && isNewRepairEvent,
                    suppressLog:
                      repairingEpisode !== undefined && !isNewRepairEvent,
                  },
                );
                const transcriptEvents = filterDaemonUiEventsForTranscript(
                  replayEvent,
                  replayUiEvents,
                  addNotice,
                  dismissNotice,
                  {
                    hideHistoryTruncation: historyHasMore,
                    suppressSideEffects:
                      repairingEpisode !== undefined && !isNewRepairEvent,
                  },
                );
                const projectedEvents =
                  subagentTranscriptModeRef.current === 'summary'
                    ? projectMainTranscriptEvents(transcriptEvents)
                    : transcriptEvents;
                const groupEvents = [...projectedEvents];
                if (replayEvent.type === 'turn_complete') {
                  const stopReason =
                    (replayEvent.data as DaemonTurnCompleteData | undefined)
                      ?.stopReason ?? 'end_turn';
                  groupEvents.push(
                    assistantDoneFromTurnEvent(replayEvent, stopReason),
                  );
                } else if (replayEvent.type === 'turn_error') {
                  groupEvents.push(
                    assistantDoneFromTurnEvent(replayEvent, 'error'),
                  );
                }
                notificationReplayEvents.push(replayEvent);
                eventGroups.push({
                  transcript: groupEvents,
                  sideEffects:
                    repairingEpisode === undefined
                      ? projectedEvents
                      : isNewRepairEvent
                        ? replayUiEvents
                        : [],
                });
                if (isNewRepairEvent) {
                  const followupSuggestion =
                    parseSidechannelFollowupSuggestion(replayEvent);
                  if (followupSuggestion) {
                    publishSidechannelFollowupSuggestion(followupSuggestion);
                  }
                  const midTurnInjected =
                    parseSidechannelMidTurnInjected(replayEvent);
                  if (midTurnInjected) {
                    publishSidechannelMidTurnInjected(midTurnInjected);
                  }
                  if (isPendingPromptEvent(replayEvent)) {
                    publishPendingPromptEvent(replayEvent);
                  }
                }
              } catch (error) {
                const message =
                  error instanceof Error ? error.message : String(error);
                if (repairingEpisode === undefined || isNewRepairEvent) {
                  addNotice({
                    severity: 'warning',
                    category: 'protocol',
                    operation: 'normalize_event',
                    code: 'daemon.replay_event_malformed',
                    message: 'Skipped malformed replay event',
                    debugMessage: message,
                    recoverable: true,
                  });
                  console.warn(
                    '[DaemonSessionProvider] skipped malformed replay event:',
                    error,
                  );
                }
                eventGroups.push({ transcript: [], sideEffects: [] });
              }
            }
            const allUiEvents = eventGroups.flatMap(
              (group) => group.transcript,
            );
            let replayExceededCapacity = false;
            let replayTrimmed = false;
            let replayTrimmedAnchor: string | undefined;
            const rebuildReplay =
              repairingEpisode !== undefined ||
              replayTarget !== undefined ||
              needsStoreReset ||
              store.getSnapshot().blocks.length === 0;
            if (rebuildReplay) {
              // Ordinary replay rebuilds under the same cap as live growth:
              // a session loaded mid-turn can carry a live journal with tens
              // of thousands of events, and retaining it all (the previous
              // uncapped rebuild) exhausted renderer memory. Trimming keeps
              // the most recent blocks; older history stays reachable via
              // pagination.
              // 通常のリプレイも、ライブでの増加と同じ上限の下で再構築する: ターン途中でロードされた
              // セッションは数万イベントの live journal を持ちうるので、全保持（以前の上限なし再構築）では
              // レンダラーのメモリを使い果たした。トリミングで最新のブロックを残し、古い履歴は
              // ページングで到達可能なままにする。
              const replayMaxBlocks =
                repairingEpisode && markerStillVisible
                  ? repairingEpisode.checkpoint.maxBlocks
                  : maxBlocks;
              const observeReplayTrim = (
                detail: DaemonTranscriptTruncationDetail,
              ) => {
                // A rewind also fires `kind: 'blocks'` but with
                // `evictedOldest: false` — it drops the NEWEST blocks and
                // leaves the oldest pagination anchor valid, so it must not
                // latch the capacity/re-anchor path (same gate as the live
                // store's onTruncation handler above).
                // 巻き戻し（rewind）も `kind: 'blocks'` を発火するが `evictedOldest: false` を伴う —
                // これは最新のブロックを落とし、最古のページングアンカーは有効なまま残すので、
                // 容量ラッチ/再アンカーの経路を作動させてはならない（上のライブストアの onTruncation と同じ条件）。
                if (detail.kind === 'blocks' && detail.evictedOldest !== false)
                  replayTrimmed = true;
              };
              // Both rebuild branches can trim (count cap or byte budget), so
              // both observe it — a marker-visible repair seeded from the
              // checkpoint is just as able to evict the pagination anchor as
              // an ordinary rebuild.
              // どちらの再構築分岐もトリミングしうる（ブロック数上限またはバイト予算）ので、両方で監視する —
              // チェックポイントから始めるマーカー表示中の修復も、通常の再構築と同じくページングアンカーを
              // 追い出しうる。
              const replayStore = createDaemonTranscriptStore(
                repairingEpisode && markerStillVisible
                  ? {
                      ...repairingEpisode.checkpoint,
                      maxBlocks: replayMaxBlocks,
                      onTruncation: observeReplayTrim,
                    }
                  : {
                      maxBlocks: replayMaxBlocks,
                      retainSubagentBlocks:
                        subagentTranscriptModeRef.current === 'full',
                      // Rebuild under the same byte budget as the live store
                      // so an oversized replay is trimmed to the same ceiling.
                      // ライブストアと同じバイト予算で再構築し、大きすぎるリプレイも同じ上限まで切り詰める。
                      ...(maxRetainedBytes !== undefined
                        ? { maxRetainedBytes }
                        : {}),
                      // The count cap and the default byte budget can both
                      // evict mid-rebuild; observe either so the pagination
                      // anchor and capacity indicator reconcile below.
                      // ブロック数上限とデフォルトのバイト予算はどちらも再構築途中で追い出しうるので、
                      // 両方を監視して、下でページングアンカーと容量インジケーターを整合させる。
                      onTruncation: observeReplayTrim,
                    },
              );
              let nextCheckpoint: DaemonTranscriptState | undefined;
              if (markerIndex < 0 && repairingEpisode === undefined) {
                // Ordinary replay needs no intermediate checkpoint. Dispatch
                // once so rebuilding a long transcript stays O(B), not O(E×B).
                // 通常のリプレイには途中のチェックポイントが不要。1 回で dispatch し、長い transcript の
                // 再構築を O(E×B) ではなく O(B) に保つ。
                replayStore.dispatch(allUiEvents);
              } else {
                for (const [index, group] of eventGroups.entries()) {
                  if (index === markerIndex) {
                    nextCheckpoint = replayStore.getSnapshot();
                  }
                  replayStore.dispatch(group.transcript);
                }
              }
              const replayState = replayStore.getSnapshot();
              // A rebuild trim (count cap or byte budget) evicted older
              // blocks; a merely saturated window leaves no in-store room
              // for pagination either way — surface capacityReached for both.
              // Repair rebuilds reconcile too: they evict the anchor just as
              // an ordinary rebuild does.
              // 再構築時のトリミング（ブロック数上限またはバイト予算）で古いブロックが追い出された場合も、
              // 単にウィンドウが飽和しているだけの場合も、どちらにせよストア内にページング用の余地は無い —
              // 両方で capacityReached を表示する。修復のための再構築も同様に整合させる: 通常の再構築と
              // 同じくアンカーを追い出すため。
              replayExceededCapacity =
                replayTrimmed ||
                (replayState.blocks.length >= replayMaxBlocks &&
                  !replayState.blocks.some(isEvictableModLog));
              if (replayExceededCapacity) {
                // The pre-trim anchor can sit inside the trimmed stretch;
                // re-anchor below to the oldest RETAINED record so
                // pagination fetches exactly the dropped records.
                // トリミング前のアンカーは切り詰められた範囲の中にあるかもしれない。下で最古の「保持」
                // レコードにアンカーを付け直し、ページングがちょうど落とされたレコードを取得するようにする。
                replayTrimmedAnchor = replayState.blocks.find(
                  (block) => (block.sourceRecordIds?.length ?? 0) > 0,
                )?.sourceRecordIds?.[0];
              }
              // Replay must never ratchet the retention window above the
              // configured cap: the committed cap is what bounds every
              // later dispatch, and an escalation here turned one large
              // replay into permanent unbounded retention.
              // リプレイが保持ウィンドウを設定上限より引き上げてはならない: 確定した上限が以後のすべての
              // dispatch を制限するので、ここで引き上げると 1 回の大きなリプレイが恒久的な無制限保持に
              // なってしまっていた。
              const committedMaxBlocks = replayMaxBlocks;
              store.reset({
                ...replayState,
                maxBlocks: committedMaxBlocks,
              });
              // 【補足】live_journal が切り詰められたマーカーがあれば、修復エピソードを登録する
              // （同じ対象で既に試行済みならそれを維持）。ターン終了後に tryLiveJournalRepair が実行する。
              if (replayTarget && nextCheckpoint) {
                const markerBlock = store
                  .getSnapshot()
                  .blocks.find(
                    (block) =>
                      block.kind === 'status' &&
                      block.source === 'history_truncated' &&
                      isRecord(block.data) &&
                      block.data['scope'] === 'live_journal',
                  );
                const existingRepair = liveJournalRepairRef.current;
                liveJournalRepairRef.current =
                  existingRepair?.target.signature === replayTarget.signature &&
                  existingRepair.attempted
                    ? existingRepair
                    : {
                        sessionId: activeSession.sessionId,
                        target: replayTarget,
                        checkpoint: {
                          ...nextCheckpoint,
                          maxBlocks: committedMaxBlocks,
                        },
                        ...(markerBlock
                          ? { markerBlockId: markerBlock.id }
                          : {}),
                        observedSnapshotEventIds: new Set(
                          liveJournal.flatMap((event) =>
                            event.id === undefined ? [] : [event.id],
                          ),
                        ),
                        snapshotLastEventId: activeSession.lastEventId ?? 0,
                        lastObservedEventId: activeSession.lastEventId ?? 0,
                        terminalSeen: false,
                        attempted: false,
                      };
              } else if (repairingEpisode) {
                liveJournalRepairRef.current = undefined;
              }
            } else if (allUiEvents.length > 0) {
              store.dispatch(allUiEvents);
            }
            const sideEffectEvents = eventGroups.flatMap(
              (group) => group.sideEffects,
            );
            if (sideEffectEvents.length > 0) {
              bumpSessionEventSignals(
                sideEffectEvents,
                setWorkspaceEventSignals,
                activeWorkspaceScoped ? activeSession.workspaceCwd : undefined,
                false,
              );
            }
            if (replayExceededCapacity) {
              transcriptHistoryRef.current.persistedReachable = true;
              if (replayTrimmed) {
                if (replayTrimmedAnchor !== undefined) {
                  transcriptHistoryRef.current.beforeRecordId =
                    replayTrimmedAnchor;
                } else {
                  // The rebuild trimmed but no retained block carries a
                  // recordId, so a re-anchor to a retained record is
                  // uncomputable. Any pre-trim anchor points at an evicted
                  // record the exclusive pagination contract can never return
                  // again — drop it unconditionally, mirroring the live store's
                  // fail-closed branch. Scanning only the fresh replayEvents
                  // would miss recordIds trimmed from the repair checkpoint in
                  // a marker-visible live-journal repair, leaving a stale anchor
                  // with the affordance still on; when no recordId ever existed
                  // the anchor is already undefined, so the drop is a no-op.
                  // 再構築でトリミングされたが、recordId を持つ保持ブロックが無いので、保持レコードへの
                  // 再アンカーは計算できない。トリミング前のアンカーは、アンカーを含まないページング仕様では
                  // 二度と返らない追い出し済みレコードを指すので — ライブストアの fail-closed 分岐と同様に
                  // 無条件に捨てる。新しい replayEvents だけを走査すると、マーカー表示中の live-journal 修復で
                  // 修復チェックポイントからトリミングされた recordId を見逃し、古いアンカーと導線が残って
                  // しまう。recordId が一度も無かった場合はアンカーは既に undefined なので、捨てても何も起きない。
                  transcriptHistoryRef.current.beforeRecordId = undefined;
                }
                // A rebuild trim can evict the records a cursor points past;
                // drop it so the beforeRecordId (re-anchored or pre-trim) is
                // authoritative.
                // 再構築時のトリミングは cursor が指す先のレコードを追い出しうるので、cursor を捨てて
                // beforeRecordId（再アンカー後またはトリミング前のもの）を正とする。
                transcriptHistoryRef.current.cursor = undefined;
              }
              // Trimmed/saturated replay content stays persisted daemon-side
              // and is fetchable through pagination, so keep the load-older
              // affordance — but only while admission has real headroom: a
              // positional anchor and byte-budget room. Without byte-budget
              // headroom (e.g. a single oversized block whose estimate alone
              // exceeds the budget) no page can ever be admitted, so offering
              // the affordance would burn it on the first click with no
              // terminal signal.
              // トリミング/飽和したリプレイ内容はデーモン側に永続化されておりページングで取得可能なので、
              // 「古い履歴を読む」導線を残す — ただし受け入れに本当の余地がある場合に限る: 位置アンカーと
              // バイト予算の空きがあること。バイト予算に余地が無い（例: 1 ブロックの見積もりだけで予算を
              // 超える）場合はどのページも受け入れられないので、導線を出すと最初のクリックで終端の通知も
              // 無く使い果たされてしまう。
              const postRebuild = store.getSnapshot();
              const olderHistoryReachable =
                Array.isArray(capabilities?.features) &&
                capabilities.features.includes(
                  SESSION_TRANSCRIPT_PAGINATION_FEATURE,
                ) &&
                transcriptHistoryRef.current.beforeRecordId !== undefined &&
                (postRebuild.retainedBytes < postRebuild.maxRetainedBytes ||
                  postRebuild.blocks.some(isEvictableModLog));
              transcriptHistoryRef.current.hasMore = olderHistoryReachable;
              transcriptHistoryRef.current.capacityReached = true;
              setTranscriptHistoryState({
                hasMore: olderHistoryReachable,
                loading: false,
                capacityReached: true,
                paginationError: false,
              });
            }
            for (const replayEvent of replayEvents) {
              settleActivePromptFromTurnEvent(
                activePromptsRef.current,
                settledPromptsRef.current,
                activeSession.sessionId,
                replayEvent,
                store,
                setPromptStatus,
                passiveAssistantDoneTimerRef,
                {
                  requireBoundPromptId: true,
                  transcriptAlreadyApplied: true,
                },
              );
              // A terminal that arrives through replay is never re-delivered
              // live: the snapshot is released below and SSE resumes from
              // `lastEventId`. Publish here or a host keyed on
              // `onAssistantTurnSettled` waits forever for a turn it can
              // already see finished. The admission key survives active
              // controller cleanup during reconnect and session switches,
              // while keeping ordinary history loading silent.
              // リプレイ経由で届いた終端イベントはライブで再配信されない: スナップショットは下で解放され、
              // SSE は `lastEventId` から再開する。ここで通知しないと、`onAssistantTurnSettled` を待つホストは
              // 既に終わったと見えているターンを永久に待ち続ける。受け入れキー（ローカルでバインドした
              // promptId）は再接続やセッション切り替え時のアクティブなコントローラーの後始末を生き延び、
              // かつ通常の履歴ロードでは通知しないようにする。
              const replaySettlement = promptSettledFromTurnEvent(
                activeSession.sessionId,
                replayEvent,
              );
              if (
                replaySettlement &&
                locallyBoundPromptIdsRef.current
                  .get(replaySettlement.sessionId)
                  ?.has(replaySettlement.promptId)
              ) {
                publishPromptSettlement(replaySettlement);
              }
            }
            if (sessionRef.current === activeSession) {
              for (const event of notificationReplayEvents) {
                turnNotifications.observe(activeSession, event, true, () =>
                  getTurnNotificationContent(
                    event,
                    store.getSnapshot().blocks,
                    getSessionDisplayName(activeSession.state),
                  ),
                );
              }
            }
            setConnection((c) => ({ ...c, catchingUp: undefined }));
            // Release the raw snapshot only after the injection above
            // completed: if normalization/dispatch threw, the recovery path
            // reloads the session, and the still-retained snapshot keeps the
            // window consistent until then. On success it is never read again
            // (SSE continues from lastEventId; older history via pagination),
            // so dropping it unpins busy-session snapshots that can reach
            // tens of MiB after adaptive journal growth.
            // 生のスナップショットは上の注入が完了してから解放する: 正規化/dispatch が例外を投げた場合、
            // 回復処理はセッションを再ロードするので、それまではスナップショットを保持してウィンドウの
            // 整合性を保つ。成功時は二度と読まれない（SSE は lastEventId から続き、古い履歴はページングで取る）
            // ので、捨てることで、journal の適応的な拡大後に数十 MiB に達しうる忙しいセッションの
            // スナップショットをメモリから解放できる。
            activeSession.consumeReplaySnapshot();
          }
          if (epochResetSessionIdRef.current === activeSession.sessionId) {
            epochResetSessionIdRef.current = undefined;
            if (!hasSessionActivePrompt()) {
              locallyBoundPromptIdsRef.current.delete(activeSession.sessionId);
            }
          }
          const reuseWorkflowMode =
            workflowModeSessionRef.current === activeSession;
          workflowModeSessionRef.current = activeSession;
          setConnection((current) => ({
            ...current,
            workflowMode: reuseWorkflowMode ? current.workflowMode : undefined,
            workflowModeStatus: 'syncing',
            workflowModePending: false,
            status: 'connected',
            sessionId: activeSession.sessionId,
            sessionContext: activeProductSessionContext,
            ...(activeSession.clientId
              ? { clientId: activeSession.clientId }
              : {}),
            workspaceCwd: activeWorkspaceScoped
              ? activeProductSessionContext.cwd
              : undefined,
            gitBranch:
              activeWorkspaceScoped &&
              current.workspaceCwd === activeProductSessionContext.cwd
                ? current.gitBranch
                : undefined,
            standaloneSession:
              activeProductSessionContext.kind === 'standalone'
                ? getStandaloneConnectionState(activeSession.session)
                : undefined,
            displayName:
              getSessionDisplayName(activeSession.state) ??
              (current.sessionId === activeSession.sessionId
                ? current.displayName
                : undefined),
            tokenUsage:
              replayTokenUsage !== undefined
                ? replayTokenUsage
                : current.sessionId === activeSession.sessionId
                  ? current.tokenUsage
                  : undefined,
            tokenCount:
              replayTokenCount !== undefined
                ? replayTokenCount
                : current.sessionId === activeSession.sessionId
                  ? (current.tokenCount ?? 0)
                  : 0,
            goalState:
              current.sessionId === activeSession.sessionId
                ? current.goalState
                : undefined,
            restoredArtifacts: activeSession.restoredArtifacts,
            restoredArtifactsSessionId: activeSession.sessionId,
            artifactCountHint: undefined,
            artifactCountHintSessionId: undefined,
            loadingTranscript: undefined,
            catchingUp: replayInjected
              ? current.catchingUp
              : isSameSessionReconnect ||
                activeSession.lastEventId != null ||
                undefined,
          }));
          // The config-sync domain belongs to the attachment, so establish it
          // here rather than at SSE setup below: resolving the pending load
          // lets first-prompt config writes start immediately, while the
          // metadata await can still be outstanding. Recreating the domain
          // after that await invalidated their ownership tokens mid-write and
          // silently dropped daemon-confirmed values (#16065).
          // 設定同期（config-sync）のドメインはアタッチに属するので、下の SSE セットアップ時ではなく
          // ここで確立する: 保留中のロードを resolve すると、メタデータの await がまだ終わっていなくても
          // 最初のプロンプトの設定書き込みをすぐに開始できる。その await の後でドメインを作り直すと、
          // 書き込み途中の所有権トークンが無効になり、デーモンが確定した値が黙って捨てられていた（#16065）。
          resetSessionConfigSync(
            sessionConfigGenerationRef.current,
            activeSession,
          );
          // 【補足】actions.ts の loadSession などが待っている Promise（PendingSessionLoad）をここで resolve し、
          // 「セッションの切り替え完了」を呼び出し元へ知らせる。
          if (pendingLoadToResolve) {
            lastHandledSessionIdRef.current = activeSession.sessionId;
            lastHandledSessionContextRef.current = activeProductSessionContext;
            lastHandledClientIdRef.current = undefined;
            pendingSessionLoadRef.current = undefined;
            if (pendingLoadToResolve.timeout !== undefined) {
              clearTimeout(pendingLoadToResolve.timeout);
            }
            if (skipNextCleanupDetachSessionRef.current === activeSession) {
              skipNextCleanupDetachSessionRef.current = undefined;
            }
            pendingLoadToResolve.resolve();
          }

          const canReuseSessionMetadata =
            skipMetadataRefreshThisIteration ||
            (attachedExistingSession &&
              connectionRef.current.commands !== undefined &&
              connectionRef.current.skills !== undefined &&
              connectionRef.current.supportedCommands !== undefined &&
              connectionRef.current.context !== undefined);
          const configCurrent = beginSessionConfigRead(
            sessionConfigGenerationRef.current,
            activeSession,
          );
          const goalStateAtLoadStart =
            connectionRef.current.sessionId === activeSession.sessionId
              ? connectionRef.current.goalState
              : undefined;
          const gitPromise = skipMetadataRefreshThisIteration
            ? Promise.resolve({ branch: connectionRef.current.gitBranch })
            : activeWorkspaceScoped && prefetchGitBranch
              ? activeSession.workspaceCwd
                ? client
                    .workspaceByCwd(activeSession.workspaceCwd)
                    .workspaceGit()
                : client.workspaceGit()
              : Promise.resolve(undefined);
          const readRecovery =
            !canReuseSessionMetadata ||
            !!connectionRef.current.context?.recovery;
          const recoveryGeneration = readRecovery
            ? advanceSessionRecoveryGeneration(
                sessionRecoveryGenerationRef.current,
                activeSession,
              )
            : undefined;
          // 【補足】セッションのメタデータ（プロバイダー/モデル、サポートコマンド、コンテキスト、git ブランチ）
          // を並列取得する。既存セッションへの再アタッチで既に持っている場合は取得を省略する。
          const metadataPromise = Promise.allSettled([
            canReuseSessionMetadata || !activeWorkspaceScoped
              ? Promise.resolve(undefined)
              : client.workspaceProviders(),
            canReuseSessionMetadata
              ? Promise.resolve(undefined)
              : activeSession.supportedCommands(),
            readRecovery ? activeSession.context() : Promise.resolve(undefined),
            gitPromise,
          ]);
          // Hydrate Goal ownership independently so unrelated metadata cannot
          // leave Slash commands blocked. Reconcile against any Goal frame
          // that landed while the read was in flight.
          // Goal（目標機能）の所有状態は独立して読み込み、無関係なメタデータのせいでスラッシュコマンドが
          // ブロックされたままにならないようにする。読み込み中に届いた Goal フレームとは整合（reconcile）させる。
          const goalPromise = activeSession
            .goal()
            .then(
              (response) => response.snapshot,
              () => undefined,
            )
            .then((goalState) => {
              if (
                disposed ||
                abort.signal.aborted ||
                sessionRef.current !== activeSession
              ) {
                return goalState;
              }
              setConnection((current) => {
                if (
                  sessionRef.current !== activeSession ||
                  current.sessionId !== activeSession.sessionId
                ) {
                  return current;
                }
                if (!goalState && goalStateAtLoadStart !== undefined) {
                  return current;
                }
                return {
                  ...current,
                  goalState: goalState
                    ? selectGoalStateFromRead(
                        current.goalState,
                        goalState,
                        goalStateAtLoadStart?.goal?.goalId,
                      )
                    : (current.goalState ?? {
                        v: 2,
                        goal: null,
                        activity: 'idle',
                      }),
                };
              });
              return goalState;
            });
          const [
            [providerResult, commandResult, contextResult, gitResult],
            goalState,
          ] = await Promise.all([metadataPromise, goalPromise]);
          if (
            disposed ||
            abort.signal.aborted ||
            sessionRef.current !== activeSession
          ) {
            return;
          }
          const providers =
            providerResult?.status === 'fulfilled'
              ? providerResult.value
              : undefined;
          const supportedCommands =
            commandResult?.status === 'fulfilled'
              ? commandResult.value
              : undefined;
          const context =
            contextResult?.status === 'fulfilled'
              ? contextResult.value
              : undefined;
          const gitBranch =
            gitResult?.status === 'fulfilled'
              ? (gitResult.value?.branch ?? undefined)
              : undefined;
          const goalStateFallback =
            goalState === undefined && goalStateAtLoadStart === undefined
              ? ({ v: 2, goal: null, activity: 'idle' } as const)
              : undefined;
          const loadWarningTexts = [
            providerResult?.status === 'rejected'
              ? loadWarningsRef.current?.models
              : undefined,
            commandResult?.status === 'rejected'
              ? loadWarningsRef.current?.commands
              : undefined,
            contextResult?.status === 'rejected'
              ? loadWarningsRef.current?.context
              : undefined,
          ].filter((warning): warning is string => Boolean(warning));
          const providerModelStatus = mapProviderStatus(providers);
          const contextModelStatus = mapSessionContextModels(context);
          const contextModelState = context?.state.models;
          const hasContextModelCatalog =
            isRecord(contextModelState) &&
            Array.isArray(contextModelState['availableModels']);
          const sessionModels =
            contextModelStatus &&
            (contextModelStatus.models.length > 0 || hasContextModelCatalog)
              ? contextModelStatus.models
              : providerModelStatus.models;
          const sessionCurrentModel =
            contextModelStatus?.currentModel ??
            providerModelStatus.currentModel;
          const providerContextWindow =
            sessionCurrentModel === providerModelStatus.currentModel
              ? providerModelStatus.contextWindow
              : providerModelStatus.models.find(
                  (model) => model.id === sessionCurrentModel,
                )?.contextWindow;
          const sessionContextWindow =
            contextModelStatus?.contextWindow ??
            sessionModels.find((model) => model.id === sessionCurrentModel)
              ?.contextWindow ??
            providerContextWindow;
          const { commands, skills } = mapSupportedCommands(supportedCommands);
          const currentMode = getCurrentMode(context);
          const configSnapshotCurrent = configCurrent();

          setConnection((current) => {
            if (
              abort.signal.aborted ||
              (sessionRef.current !== undefined &&
                sessionRef.current !== activeSession) ||
              current.sessionId !== activeSession.sessionId
            ) {
              return current;
            }
            const recoverySnapshotCurrent =
              context?.sessionId === activeSession.sessionId &&
              recoveryGeneration !== undefined &&
              sessionRecoveryGenerationRef.current.get(activeSession) ===
                recoveryGeneration;
            const nextContext =
              configSnapshotCurrent && context
                ? context
                : (current.context ??
                  (context?.recovery
                    ? {
                        v: context.v,
                        sessionId: context.sessionId,
                        workspaceCwd: context.workspaceCwd,
                        state: {},
                      }
                    : undefined));
            return {
              ...current,
              status: 'connected',
              sessionId: activeSession.sessionId,
              // Surface the bound client id for consumers of legacy
              // originator-stamped frames.
              // 送信元（originator）が刻印された旧形式のフレームを扱う利用側のために、バインドされた
              // クライアント ID を公開する。
              ...(activeSession.clientId
                ? { clientId: activeSession.clientId }
                : {}),
              sessionContext: activeProductSessionContext,
              workspaceCwd: activeWorkspaceScoped
                ? activeProductSessionContext.cwd
                : undefined,
              standaloneSession:
                activeProductSessionContext.kind === 'standalone'
                  ? getStandaloneConnectionState(activeSession.session)
                  : undefined,
              // A fulfilled supported-commands fetch is authoritative even when
              // it returns an empty list: fall back to the preserved
              // `current.commands` only when the fetch was skipped or failed
              // (supportedCommands === undefined). Keying on length instead
              // would let a genuinely-empty snapshot leave a stale command list
              // in place (see getConnectionAfterSessionClear, which now
              // preserves commands across a clear).
              // サポートコマンドの取得が成功した場合は、空リストが返っても正とする: 保存済みの
              // `current.commands` にフォールバックするのは取得がスキップまたは失敗した場合
              // （supportedCommands === undefined）だけ。長さで判定すると、本当に空のスナップショットで
              // 古いコマンド一覧が残ってしまう（getConnectionAfterSessionClear は今やクリアをまたいで
              // コマンドを保持するため）。
              commands:
                supportedCommands !== undefined ? commands : current.commands,
              skills: supportedCommands !== undefined ? skills : current.skills,
              models:
                configSnapshotCurrent &&
                (sessionModels.length > 0 || hasContextModelCatalog)
                  ? sessionModels
                  : current.models,
              currentModel: configSnapshotCurrent
                ? (sessionCurrentModel ?? current.currentModel)
                : current.currentModel,
              currentMode: configSnapshotCurrent
                ? (currentMode ??
                  current.currentMode ??
                  providerModelStatus.currentMode)
                : current.currentMode,
              planExecutionMode:
                configSnapshotCurrent && currentMode !== undefined
                  ? getPlanExecutionMode(context)
                  : current.planExecutionMode,
              ...(configSnapshotCurrent && context !== undefined
                ? {
                    ...mapWorkflowMode(context.state.configOptions ?? []),
                    workflowModeStatus: 'syncing' as const,
                  }
                : {}),
              reasoning:
                configSnapshotCurrent && context !== undefined
                  ? mapSessionContextReasoning(context)
                  : current.reasoning,
              displayName:
                getSessionDisplayName(activeSession.state) ??
                current.displayName,
              contextWindow: configSnapshotCurrent
                ? (sessionContextWindow ?? current.contextWindow)
                : current.contextWindow,
              providers: activeWorkspaceScoped
                ? configSnapshotCurrent
                  ? (providers ?? current.providers)
                  : current.providers
                : undefined,
              supportedCommands: supportedCommands ?? current.supportedCommands,
              context: nextContext
                ? {
                    ...nextContext,
                    recovery: recoverySnapshotCurrent
                      ? context?.recovery
                      : ((current.context?.sessionId === activeSession.sessionId
                          ? current.context.recovery
                          : undefined) ??
                        (context?.recovery
                          ? { ...context.recovery, canContinue: false }
                          : undefined)),
                  }
                : undefined,
              // Reconcile rather than reference-compare: the load response and
              // any frame that arrived during the load window share a revision
              // domain, and routing through `selectGoalState` is what registers
              // the cleared-goal tombstone that keeps a later stale frame from
              // resurrecting a cleared goal. The read is stamped with the goal
              // observed when it was issued (`goalStateAtLoadStart`) — a create
              // that lands inside the load window must not be wiped, and
              // tombstoned, by a bare-null answer that predates it.
              // 参照比較ではなく整合（reconcile）させる: ロード応答とロード中に届いたフレームは同じ
              // リビジョン空間を共有しており、`selectGoalState` を通すことで「クリア済み goal の墓標
              // （tombstone）」が登録され、後から来た古いフレームがクリア済みの goal を復活させるのを防ぐ。
              // 読み込みには発行時に観測した goal（`goalStateAtLoadStart`）が刻印されている —
              // ロード中に作成された goal を、それより前の単なる null 応答で消して墓標化してはならない。
              goalState: goalState
                ? selectGoalStateFromRead(
                    current.goalState,
                    goalState,
                    goalStateAtLoadStart?.goal?.goalId,
                  )
                : (current.goalState ?? goalStateFallback),
              gitBranch:
                activeWorkspaceScoped &&
                prefetchGitBranch &&
                gitResult.status === 'fulfilled'
                  ? gitBranch
                  : activeWorkspaceScoped
                    ? current.gitBranch
                    : undefined,
              gitStatus: activeWorkspaceScoped ? current.gitStatus : undefined,
              capabilities: capabilities ?? current.capabilities,
              loadingTranscript: undefined,
              catchingUp:
                // Replay already injected above — keep the cleared flag rather
                // than re-arming it (nothing before SSE would clear it again).
                // リプレイは上で注入済み — クリアしたフラグを再設定せずそのまま保つ（SSE より前に
                // それを再びクリアする処理は無いため）。
                replayInjected
                  ? current.catchingUp
                  : isSameSessionReconnect ||
                    activeSession.lastEventId != null ||
                    undefined,
            };
          });
          if (loadWarningTexts.length > 0) {
            const existingWarningTexts = repairingEpisode
              ? new Set(
                  store
                    .getSnapshot()
                    .blocks.flatMap((block) =>
                      block.kind === 'status' ? [block.text] : [],
                    ),
                )
              : undefined;
            const warningEvents = loadWarningTexts
              .filter((text) => !existingWarningTexts?.has(text))
              .map((text) => ({
                type: 'status' as const,
                text,
              }));
            if (warningEvents.length > 0) {
              store.dispatch(warningEvents);
            }
            const repair = liveJournalRepairRef.current;
            if (
              warningEvents.length > 0 &&
              repair?.sessionId === activeSession.sessionId
            ) {
              const checkpointStore = createDaemonTranscriptStore({
                ...repair.checkpoint,
                maxBlocks: repair.checkpoint.maxBlocks,
              });
              checkpointStore.dispatch(warningEvents);
              repair.checkpoint = checkpointStore.getSnapshot();
            }
          }
          let sawEvent = false;
          let resyncRequested = false;
          const requestEpochResetReload = () => {
            console.warn(
              '[DaemonSessionProvider] event stream resync (sessionId=%s, reason=epoch_reset)',
              activeSession.sessionId,
            );
            invalidateGeneratedUi(activeSession, 'epoch', null);
            // An epoch reset means the daemon/EventBus timeline was rebuilt.
            // The current SSE cursor and any restored/local prompt activity may
            // describe the old epoch, so do a full /load and let
            // hasActivePrompt from that fresh snapshot become authoritative.
            // エポックリセットは、デーモン/EventBus のタイムラインが作り直されたことを意味する。
            // 現在の SSE カーソルや、復元済み/ローカルのプロンプト実行状態は古いエポックのものかもしれない
            // ので、/load をやり直し、その新しいスナップショットの hasActivePrompt を正とする。
            const active = activePromptsRef.current.get(
              activeSession.sessionId,
            );
            if (locallyBoundPromptIdsRef.current.has(activeSession.sessionId)) {
              epochResetSessionIdRef.current = activeSession.sessionId;
            }
            active?.controller.abort();
            activePromptsRef.current.delete(activeSession.sessionId);
            if (restoredActivePrompt) {
              settleRestoredActivePrompt();
            }
            clearPassiveAssistantDoneTimer(passiveAssistantDoneTimerRef);
            setPromptStatus('idle');
            clearPendingTranscriptEvents();
            // Keep the visible transcript until the replacement snapshot loads.
            // 代わりのスナップショットがロードされるまで、表示中の transcript はそのまま残す。
            resyncSnapshotPending = true;
            if (!sessionAdapterRef.current) activeSession.setLastEventId(0);
            reconnectSessionId = activeSession.sessionId;
            resyncRequested = true;
            nextSseConnectReason = 'state_resync';
            session = undefined;
            sessionRef.current = undefined;
            hasCurrentSessionActivePromptRef.current = () => false;
            settleCurrentSessionRestoredPromptRef.current = () => false;
            setConnection((current) => ({
              ...current,
              status: 'connecting',
              error: undefined,
              errorStatus: resolveConnectionErrorStatus(
                undefined,
                current.errorStatus,
              ),
            }));
          };
          // 【補足】ここから SSE イベントストリームの購読準備。eventStreamController は
          // このストリームだけを中断するための AbortController で、Provider 全体の abort にも連動させる。
          const eventStreamController = new AbortController();
          eventStream = {
            sessionId: activeSession.sessionId,
            controller: eventStreamController,
            restartRequested: false,
          };
          eventStreamRef.current = eventStream;
          configStreamOwner = activeSession;
          const configState = getSessionConfigSync(
            sessionConfigGenerationRef.current,
            activeSession,
          );
          const isConfigOwner = () =>
            !disposed &&
            !abort.signal.aborted &&
            !eventStreamController.signal.aborted &&
            sessionRef.current === activeSession &&
            eventStreamRef.current === eventStream &&
            sessionConfigGenerationRef.current.get(activeSession) ===
              configState;
          let acceptingConfig = activeSession.lastEventId === undefined;
          let initialConfigReadRequested = false;
          const refreshConfig = () => {
            if (!isConfigOwner()) return;
            queueSessionConfigRefresh(
              sessionConfigGenerationRef.current,
              activeSession,
              () => {
                if (!isConfigOwner()) return;
                const readCurrent = beginSessionConfigRead(
                  sessionConfigGenerationRef.current,
                  activeSession,
                );
                void withActionTimeout(
                  activeSession.context(),
                  'Refresh session configuration timed out',
                ).then(
                  (updated) => {
                    setConnectionSynchronous((current) =>
                      isConfigOwner() &&
                      readCurrent() &&
                      current.sessionId === activeSession.sessionId
                        ? updated.sessionId === activeSession.sessionId
                          ? applySessionConfigContext(current, updated)
                          : { ...current, workflowModeStatus: 'unknown' }
                        : current,
                    );
                  },
                  () =>
                    setConnectionSynchronous((current) =>
                      isConfigOwner() && readCurrent()
                        ? { ...current, workflowModeStatus: 'unknown' }
                        : current,
                    ),
                );
              },
            );
          };
          const requestInitialConfigRead = () => {
            if (
              initialConfigReadRequested ||
              !acceptingConfig ||
              !isConfigOwner()
            )
              return;
            initialConfigReadRequested = true;
            refreshConfig();
          };
          const abortEventStream = () =>
            eventStreamController.abort(abort.signal.reason);
          abort.signal.addEventListener('abort', abortEventStream, {
            once: true,
          });
          removeProviderAbortListener = () =>
            abort.signal.removeEventListener('abort', abortEventStream);
          const sseConnectReason = nextSseConnectReason;
          nextSseConnectReason = undefined;
          const recoveryEventCursor = activeSession.lastEventId ?? 0;
          trajectoryLiveStore.reconnect(
            activeSession,
            activeSession.lastEventId === undefined,
          );
          // 【補足】SSE のメイン受信ループ。`for await ... of` は非同期イテレーター（AsyncIterable）を
          // 1 件ずつ await しながら回す構文で、events() はデーモンからの SSE を DaemonEvent として順に返す。
          // ストリームが切れるとループを抜け、後続のエラー処理/再接続へ進む。各イベントでは:
          //   設定同期 → 削除/巻き戻し/サイドチャネル等の特殊イベント処理 → 正規化 → transcript へ enqueue
          //   → プロンプト状態の更新 → ワークスペース変更シグナルの通知、を行う。
          for await (const event of activeSession.events({
            signal: eventStreamController.signal,
            maxQueued,
            onEpoch: () => requestInitialConfigRead(),
            ...(sseConnectReason ? { sseConnectReason } : {}),
          })) {
            if (sessionRef.current !== activeSession) {
              break;
            }
            if (event.type === 'replay_complete') acceptingConfig = true;
            requestInitialConfigRead();
            const configUpdate = getConfigOptionsUpdate(event);
            if (configUpdate && acceptingConfig && isConfigOwner()) {
              observeSessionConfig(
                sessionConfigGenerationRef.current,
                activeSession,
              );
              setConnectionSynchronous((current) =>
                isConfigOwner() && current.sessionId === activeSession.sessionId
                  ? applyConfigOptions(current, configUpdate.configOptions)
                  : current,
              );
              if (
                mapWorkflowMode(configUpdate.configOptions)
                  .workflowModeStatus === 'unknown'
              )
                refreshConfig();
            }
            trajectoryLiveStore.ingest(
              activeSession,
              event,
              activeSession.eventEpoch,
            );
            if (!sawEvent) {
              sawEvent = true;
              reconnectAttempt = 0;
              retryablePayloadTooLargeAttempts = 0;
            }
            const currentRepair = liveJournalRepairRef.current;
            if (
              currentRepair?.sessionId === activeSession.sessionId &&
              event.id !== undefined
            ) {
              currentRepair.lastObservedEventId = Math.max(
                currentRepair.lastObservedEventId,
                event.id,
              );
            }
            try {
              turnNavigationStore.handleSessionEvent(event.type);
              if (event.type === 'session_messages_deleted') {
                invalidateGeneratedUi(activeSession, 'deleted');
                if (event.originatorClientId !== activeSession.clientId) {
                  setConnection((current) => ({
                    ...current,
                    loadingTranscript: true,
                  }));
                  const before = store.getSnapshot().blocks;
                  const data = event.data as {
                    deletedGroupIds: string[];
                    deletedPromptIds: string[];
                  };
                  removeDeletedMessageBlocks(
                    store,
                    data.deletedGroupIds,
                    data.deletedPromptIds,
                  );
                  void repairReloadRef
                    .current?.(new AbortController().signal)
                    .finally(() => {
                      if (
                        sessionRef.current?.sessionId ===
                        activeSession.sessionId
                      )
                        restoreLocalDeletionBlocks(store, before);
                    })
                    .catch((error: unknown) => {
                      console.warn(
                        'Failed to reload deleted message history',
                        error,
                      );
                    });
                }
                continue;
              }
              if (event.type === 'session_rewound') {
                invalidateGeneratedUi(activeSession, 'rewound');
              }

              const followupSuggestion =
                parseSidechannelFollowupSuggestion(event);
              if (followupSuggestion) {
                publishSidechannelFollowupSuggestion(followupSuggestion);
                continue;
              }
              const midTurnInjected = parseSidechannelMidTurnInjected(event);
              if (midTurnInjected) {
                // Keep the sidechannel for queue dedupe, but still normalize the
                // event below so chat UIs can render the inserted-message status.
                // キューの重複排除のためにサイドチャネルへ流しつつ、チャット UI が「メッセージ挿入」の
                // ステータスを描画できるよう、下でイベントの正規化も続行する。
                publishSidechannelMidTurnInjected(midTurnInjected);
                if (event.originatorClientId !== activeSession.clientId) {
                  publishSidechannelRemotePrompt({
                    sessionId: activeSession.sessionId,
                    kind: 'prompt',
                  });
                }
                if (sessionRef.current !== activeSession) break;
              }
              if (isPendingPromptEvent(event)) {
                if (
                  event.type === 'pending_prompt_completed' &&
                  isRecord(event.data) &&
                  event.data['state'] === 'removed' &&
                  typeof event.data['promptId'] === 'string'
                ) {
                  turnNavigationStore.recordPromptRemoved(
                    event.data['promptId'],
                  );
                }
                publishPendingPromptEvent(event);
                if (sessionRef.current !== activeSession) break;
                if (event.type === 'pending_prompt_started') {
                  clearPassiveAssistantDoneTimer(passiveAssistantDoneTimerRef);
                  setPromptStatus('waiting');
                }
              }
              const backgroundTerminal =
                connectionRef.current.backgroundTurn !== undefined &&
                eventPromptId(event) ===
                  connectionRef.current.backgroundTurn.turnId;
              const localPrompt = activePromptsRef.current.get(
                activeSession.sessionId,
              );
              const ignoreStaleTerminal =
                (event.type === 'turn_complete' ||
                  event.type === 'turn_error') &&
                connectionRef.current.backgroundTurn &&
                eventPromptId(event) !==
                  connectionRef.current.backgroundTurn.turnId &&
                (!localPrompt ||
                  (localPrompt.promptId !== undefined &&
                    eventPromptId(event) !== localPrompt.promptId));
              const normalizedUiEvents = normalizeAndFilterEvent(
                event,
                activeSession.clientId,
                eventOptionsRef.current,
                (update) => {
                  if (sessionRef.current !== activeSession) return;
                  setConnectionSynchronous(update);
                },
              );
              const uiEvents = filterDaemonUiEventsForTranscript(
                event,
                normalizedUiEvents,
                addNotice,
                dismissNotice,
              );
              // A `/send` message is recorded here without a turn here, so it
              // never says this session is working.
              // `/send` メッセージはここでターンを伴わずに記録されるので、このセッションが
              // 作業中であることを示すものではない。
              const turnEvents = uiEvents.filter((e) => !isSentMessageEvent(e));
              if (
                event.originatorClientId !== activeSession.clientId &&
                uiEvents.some((item) => item.type === 'user.text.delta')
              ) {
                publishSidechannelRemotePrompt({
                  sessionId: activeSession.sessionId,
                  kind: 'prompt',
                });
              }
              if (
                event.type === 'model_switched' &&
                isRecord(event.data) &&
                event.data['subscriptionSignedOut'] === true &&
                activeWorkspaceScoped &&
                sessionRef.current === activeSession
              ) {
                void refreshModelsRef
                  .current?.(undefined, { reloadProviders: false })
                  .catch((error: unknown) =>
                    console.warn(
                      'Unable to read models after a model switch',
                      error,
                    ),
                  );
              }
              const recoveryEventCurrent =
                (context?.recovery ||
                  connectionRef.current.context?.recovery) &&
                (event.id === undefined || event.id > recoveryEventCursor);
              if (
                recoveryEventCurrent &&
                (event.type === 'pending_prompt_started' ||
                  hasActiveGenerationSignal(turnEvents) ||
                  turnEvents.some((item) => item.type === 'user.text.delta'))
              ) {
                advanceSessionRecoveryGeneration(
                  sessionRecoveryGenerationRef.current,
                  activeSession,
                );
                setConnection((current) =>
                  sessionRef.current === activeSession &&
                  current.context?.recovery?.canContinue
                    ? {
                        ...current,
                        context: {
                          ...current.context,
                          recovery: {
                            ...current.context.recovery,
                            canContinue: false,
                          },
                        },
                      }
                    : current,
                );
              }
              const generatedUiPolicyChanged = uiEvents.some(
                (item) =>
                  item.type === 'workspace.tool.toggled' ||
                  item.type === 'workspace.mcp.server_changed' ||
                  item.type === 'workspace.mcp.server_restarted' ||
                  item.type === 'workspace.extensions.changed' ||
                  (item.type === 'workspace.settings.changed' &&
                    (item.key === 'settings_reloaded' ||
                      item.key === 'mcp' ||
                      item.key.startsWith('mcp.') ||
                      item.key === 'mcpServers' ||
                      item.key.startsWith('mcpServers.') ||
                      item.key === 'tools' ||
                      item.key.startsWith('tools.'))),
              );
              if (
                generatedUiPolicyChanged ||
                (recoveryEventCurrent &&
                  (event.type === 'turn_complete' ||
                    event.type === 'turn_error' ||
                    // A rewind can drop the interrupted turn itself.
                    // 巻き戻しは中断されたターン自体を落とすことがある。
                    event.type === 'session_rewound' ||
                    uiEvents.some((item) => item.type === 'prompt.cancelled')))
              ) {
                const generation = advanceSessionRecoveryGeneration(
                  sessionRecoveryGenerationRef.current,
                  activeSession,
                );
                const policyConfigCurrent = generatedUiPolicyChanged
                  ? beginSessionConfigRead(
                      sessionConfigGenerationRef.current,
                      activeSession,
                    )
                  : undefined;
                const publishContext = (
                  updated?: DaemonSessionContextStatus,
                  configReadSettled = false,
                ) => {
                  // Publish receipt invalidation even when the read fails or
                  // the response owner is wrong.
                  // 読み込みが失敗しても、応答の所有者が違っても、受領の無効化は発行する。
                  if (
                    disposed ||
                    abort.signal.aborted ||
                    eventStreamController.signal.aborted
                  )
                    return;
                  setConnection((current) => {
                    if (
                      current.sessionId !== activeSession.sessionId ||
                      eventStreamRef.current !== eventStream ||
                      sessionRef.current !== activeSession
                    )
                      return current;
                    const next =
                      policyConfigCurrent?.() && isConfigOwner()
                        ? updated?.sessionId === activeSession.sessionId
                          ? applyConfigOptions(
                              current,
                              updated.state.configOptions ?? [],
                            )
                          : configReadSettled
                            ? {
                                ...current,
                                workflowModeStatus: 'unknown' as const,
                              }
                            : current
                        : current;
                    return next.context &&
                      updated?.sessionId === activeSession.sessionId &&
                      generation ===
                        sessionRecoveryGenerationRef.current.get(activeSession)
                      ? {
                          ...next,
                          context: {
                            ...next.context,
                            recovery: updated.recovery,
                          },
                        }
                      : { ...next };
                  });
                };
                if (generatedUiPolicyChanged) {
                  invalidateGeneratedUi(activeSession, 'policy', null);
                  activeSession.session.generatedUi = undefined;
                  publishContext();
                }
                void withActionTimeout(
                  activeSession.context(),
                  'Refresh session context timed out',
                ).then(
                  (updated) => publishContext(updated, true),
                  () => publishContext(undefined, true),
                );
              }
              const transcriptUiEvents =
                subagentTranscriptModeRef.current === 'summary'
                  ? projectMainTranscriptEvents(uiEvents)
                  : uiEvents;
              if (event.type === 'state_resync_required') {
                const reason =
                  typeof event.data === 'object' && event.data !== null
                    ? (event.data as Record<string, unknown>).reason
                    : undefined;
                if (reason === 'epoch_reset') {
                  requestEpochResetReload();
                  break;
                }
              }
              bumpSessionEventSignals(
                uiEvents,
                setWorkspaceEventSignals,
                activeWorkspaceScoped
                  ? activeProductSessionContext.cwd
                  : undefined,
              );
              if (turnEvents.length > 0) {
                const hasGenerationSignal =
                  hasActiveGenerationSignal(turnEvents);
                setPromptStatus((current) =>
                  current === 'waiting' ||
                  (current === 'idle' && hasGenerationSignal)
                    ? 'streaming'
                    : current,
                );
              }
              // Flush buffered transcript events before settling a turn so the
              // turn's content is applied ahead of the assistant.done that
              // settle (and the restored-prompt / observer branches below)
              // dispatch. Guarded to turn terminals so steady streaming keeps
              // batching.
              // ターンを確定させる前にバッファ中の transcript イベントをフラッシュし、そのターンの
              // 内容が、確定処理（および下の復元プロンプト/観察者の分岐）が dispatch する assistant.done
              // より前に適用されるようにする。ターンの終端イベントに限定し、定常的なストリーミングでは
              // バッチ化を維持する。
              const pendingRepair = liveJournalRepairRef.current;
              const repairTargetsTerminal =
                pendingRepair?.sessionId === activeSession.sessionId &&
                (event.type === 'turn_complete' ||
                  event.type === 'turn_error') &&
                eventPromptId(event) === pendingRepair.target.promptId;
              if (
                event.type === 'turn_complete' ||
                event.type === 'turn_error'
              ) {
                flushTranscriptSync();
              }
              // An old background terminal must not claim a local prompt
              // whose HTTP admission has not returned its ID yet.
              // 古いバックグラウンド実行の終端イベントが、HTTP での受付がまだ ID を返していない
              // ローカルのプロンプトを「完了」扱いしてはならない。
              const activePromptSettled =
                !backgroundTerminal &&
                !ignoreStaleTerminal &&
                settleActivePromptFromTurnEvent(
                  activePromptsRef.current,
                  settledPromptsRef.current,
                  activeSession.sessionId,
                  event,
                  store,
                  setPromptStatus,
                  passiveAssistantDoneTimerRef,
                );
              let restoredPromptSettled = false;
              if (
                !activePromptSettled &&
                !ignoreStaleTerminal &&
                // A background execution's own terminal is not authoritative
                // for a restored FOREGROUND prompt; the live-state authority
                // still releases a background-only session on its next poll.
                // バックグラウンド実行自身の終端イベントは、復元された「フォアグラウンド」のプロンプトに
                // ついては正ではない。バックグラウンドのみのセッションは、ライブ状態の権威側が次の
                // ポーリングで解放する。
                !(
                  backgroundTerminal &&
                  getDaemonActivePrompt(activeSession) === true
                ) &&
                restoredActivePrompt &&
                (event.type === 'turn_complete' || event.type === 'turn_error')
              ) {
                // A refreshed page restores an already-running prompt without a
                // local ActivePrompt entry or prompt promise to settle. The daemon
                // terminal event is still authoritative, so end the restored
                // running state here instead of relying on the observer branch.
                // リロードしたページは、ローカルの ActivePrompt エントリも確定させるプロンプトの Promise も
                // 無いまま、既に実行中のプロンプトを復元する。デーモンの終端イベントは依然として正なので、
                // 観察者の分岐に頼らず、ここで復元された実行中状態を終わらせる。
                settleRestoredActivePrompt();
                restoredPromptSettled = true;
                clearPassiveAssistantDoneTimer(passiveAssistantDoneTimerRef);
                const stopReason =
                  event.type === 'turn_complete'
                    ? ((event.data as DaemonTurnCompleteData | undefined)
                        ?.stopReason ?? 'end_turn')
                    : 'error';
                dispatchTranscriptNow(
                  assistantDoneFromTurnEvent(event, stopReason),
                );
                if (!hasSessionActivePrompt()) {
                  setPromptStatus('idle');
                }
              }
              const hasBlockPathDebugEvent = uiEvents.some(
                (e) =>
                  e.type === 'debug' &&
                  !isUnrecognizedDiagnosticReason(e.debugReason),
              );
              // The debug guard below reads the committed store's active
              // assistant block, but batching leaves earlier chunks from this
              // same burst in the pending buffer until the macrotask flush. An
              // observer burst that interleaves a debug event between assistant
              // chunks would otherwise miss the still-pending assistant block
              // and let the debug event split it. Commit the buffer first so the
              // guard sees the effective state. Scoped to block-path debug events
              // because unrecognized diagnostics route to the sidechannel.
              // 下の debug ガードは確定済みストアのアクティブなアシスタントブロックを読むが、バッチ化により、
              // 同じバースト内の先行チャンクはマクロタスクでのフラッシュまで保留バッファに残る。観察者側の
              // バーストでアシスタントのチャンクの間に debug イベントが挟まると、まだ保留中のアシスタント
              // ブロックを見逃し、debug イベントがそれを分割してしまう。そこで先にバッファを確定させ、
              // ガードが実効状態を見られるようにする。未認識の診断はサイドチャネルへ回るので、対象は
              // ブロック経路の debug イベントに限定する。
              if (!hasSessionActivePrompt() && hasBlockPathDebugEvent) {
                flushTranscriptSync();
              }
              const shouldGuardAssistant =
                !hasSessionActivePrompt() &&
                store.getSnapshot().activeAssistantBlockId != null;
              // `unrecognized_*` debug events route to the sidechannel
              // instead of `blocks[]` (#8823), so they cannot split the
              // streaming assistant block and must not be dropped here;
              // only block-path debug events still need the guard.
              // `unrecognized_*` の debug イベントは `blocks[]` ではなくサイドチャネルへ回る（#8823）ので、
              // ストリーミング中のアシスタントブロックを分割することはなく、ここで捨ててはならない。
              // ガードが必要なのはブロック経路の debug イベントだけ。
              const eventsToDispatch = shouldGuardAssistant
                ? transcriptUiEvents.filter(
                    (e) =>
                      e.type !== 'debug' ||
                      isUnrecognizedDiagnosticReason(e.debugReason),
                  )
                : transcriptUiEvents;
              enqueueTranscriptEvents(eventsToDispatch);
              for (const uiEvent of uiEvents) {
                if (
                  event.type === 'prompt_cancelled' &&
                  uiEvent.type === 'prompt.cancelled' &&
                  (restoredActivePrompt ||
                    uiEvent.originatorClientId !== activeSession.clientId)
                ) {
                  dispatchTranscriptNow(
                    assistantDoneFromTurnEvent(event, 'cancelled'),
                  );
                  const cancellingRestoredPrompt = restoredActivePrompt;
                  settleRestoredActivePrompt();
                  restoredPromptSettled = true;
                  clearPassiveAssistantDoneTimer(passiveAssistantDoneTimerRef);
                  if (!cancellingRestoredPrompt) {
                    activePromptsRef.current.delete(activeSession.sessionId);
                  }
                  if (!hasSessionActivePrompt()) {
                    setPromptStatus('idle');
                  }
                } else if (uiEvent.type === 'session.replay_complete') {
                  // Flush first so the awaitingResync read below reflects every
                  // event up to replay_complete (e.g. a buffered
                  // state_resync_required from this same burst).
                  // 先にフラッシュし、下の awaitingResync の読み取りが replay_complete までのすべての
                  // イベント（例: 同じバーストでバッファされた state_resync_required）を反映するようにする。
                  flushTranscriptSync();
                  setConnection((c) => ({ ...c, catchingUp: undefined }));
                  if (store.getSnapshot().awaitingResync) {
                    store.clearAwaitingResync();
                  }
                  if (!hasSessionActivePrompt()) {
                    clearPassiveAssistantDoneTimer(
                      passiveAssistantDoneTimerRef,
                    );
                    dispatchTranscriptNow({
                      type: 'assistant.done',
                      reason: 'replay_complete',
                    });
                    // "History caught up" is not "turn finished". Finishing the
                    // replayed streaming block above is right either way, but
                    // an observer pane reconnecting mid-turn would otherwise
                    // settle here and — inside a long silent tool call there is
                    // no next event to revive it — stay settled (#9487).
                    // 「履歴が追いついた」は「ターンが終わった」ではない。上でリプレイされたストリーミング
                    // ブロックを完了させるのはどちらにせよ正しいが、ターン途中で再接続した観察者ペインは
                    // そうしないとここで確定してしまい — 長く静かなツール呼び出し中には復帰させる次の
                    // イベントが無いので — 確定したままになる（#9487）。
                    if (maySettleToIdle()) {
                      setPromptStatus('idle');
                    }
                  }
                }
              }
              // A restored active prompt is not in activePromptsRef because this
              // browser did not submit it. Treat it as active here too; otherwise
              // the passive observer timer can briefly mark a still-running turn
              // idle between sparse tool/thinking updates.
              // 復元された実行中プロンプトは、このブラウザが送信したものではないので activePromptsRef に無い。
              // ここでもそれを実行中として扱う。そうしないと、ツール/思考の更新がまばらな間に、受動的な
              // 観察者タイマーがまだ実行中のターンを一瞬 idle にしてしまう。
              // 【補足】「観察者（observer）」= このブラウザ以外（別タブ・別クライアント）が送ったプロンプトを
              // 眺めているだけの状態。イベントから実行状態を推測して表示する。
              const isObserver =
                !activePromptSettled &&
                !restoredPromptSettled &&
                !hasSessionActivePrompt();
              if (isObserver) {
                const hasUserMsg = turnEvents.some(
                  (e) => e.type === 'user.text.delta',
                );
                if (hasUserMsg) {
                  setPromptStatus('waiting');
                } else if (hasActiveGenerationSignal(turnEvents)) {
                  setPromptStatus((current) =>
                    current === 'idle' ? 'streaming' : current,
                  );
                }
              }
              if (
                isObserver &&
                !ignoreStaleTerminal &&
                event.type === 'turn_complete'
              ) {
                clearPassiveAssistantDoneTimer(passiveAssistantDoneTimerRef);
                const stopReason =
                  (event.data as DaemonTurnCompleteData | undefined)
                    ?.stopReason ?? 'end_turn';
                dispatchTranscriptNow(
                  assistantDoneFromTurnEvent(event, stopReason),
                );
                setPromptStatus('idle');
              } else if (
                isObserver &&
                !ignoreStaleTerminal &&
                event.type === 'turn_error'
              ) {
                clearPassiveAssistantDoneTimer(passiveAssistantDoneTimerRef);
                dispatchTranscriptNow(
                  assistantDoneFromTurnEvent(event, 'error'),
                );
                setPromptStatus('idle');
              } else if (isObserver && hasActiveGenerationSignal(turnEvents)) {
                schedulePassiveAssistantDone(
                  store,
                  passiveAssistantDoneTimerRef,
                  'passive_observer',
                  3000,
                  () => {
                    // Silence is not a terminal signal: one tool call
                    // routinely runs far longer than this window without
                    // emitting an event, and dropping the pane's loading
                    // state there is exactly the mid-turn indicator loss in
                    // #9487. The stale streaming block is still finished
                    // above; settle the prompt state only when the daemon
                    // does not contradict it.
                    // 無音は終端シグナルではない: ツール呼び出し 1 回がこの時間枠よりずっと長くイベントを
                    // 出さずに動くのはよくあることで、そこでペインの読み込み中表示を落とすのがまさに #9487 の
                    // ターン途中でのインジケーター消失。古いストリーミングブロックは上で完了させるが、
                    // プロンプト状態はデーモンがそれと矛盾しない場合にのみ確定させる。
                    if (!maySettleToIdle()) return;
                    setPromptStatus('idle');
                  },
                );
              }
              if (sessionRef.current === activeSession) {
                turnNotifications.observe(activeSession, event, false, () => {
                  if (event.type === 'permission_request')
                    flushTranscriptSync();
                  return getTurnNotificationContent(
                    event,
                    store.getSnapshot().blocks,
                    connectionRef.current.sessionId === activeSession.sessionId
                      ? connectionRef.current.displayName
                      : getSessionDisplayName(activeSession.state),
                  );
                });
              }
              if (
                event.type === 'turn_complete' ||
                event.type === 'turn_error'
              ) {
                // `turn_error` adds its terminal error block after the earlier
                // pre-settlement flush. Commit that projection before hosts run.
                // `turn_error` は、先の確定前フラッシュの後に終端のエラーブロックを追加する。
                // ホスト側の処理が走る前に、その反映を確定させる。
                flushTranscriptSync();
                const settlement = promptSettledFromTurnEvent(
                  activeSession.sessionId,
                  event,
                );
                if (settlement && !repairTargetsTerminal) {
                  publishPromptSettlement(settlement);
                }
              }
              if (repairTargetsTerminal && pendingRepair) {
                pendingRepair.terminalSeen = true;
                queueMicrotask(tryLiveJournalRepair);
              } else if (pendingRepair?.terminalSeen) {
                queueMicrotask(tryLiveJournalRepair);
              }
              // ── state_resync_required handling ──────────────────────
              // Resyncs are transcript recovery signals, not prompt terminal
              // signals. For epoch_reset and ring_evicted we reload the session
              // snapshot; the fresh /load response is the source of truth for
              // hasActivePrompt and transcript replay.
              // （── state_resync_required の処理 ──）
              // 再同期は transcript の回復シグナルであり、プロンプトの終端シグナルではない。epoch_reset と
              // ring_evicted ではセッションのスナップショットを再ロードする。新しい /load 応答が
              // hasActivePrompt と transcript リプレイの正となる。
              if (event.type === 'state_resync_required') {
                const reason =
                  typeof event.data === 'object' && event.data !== null
                    ? (event.data as Record<string, unknown>).reason
                    : undefined;
                if (reason !== 'epoch_reset') {
                  // Resync asks us to rebuild transcript state, but it is not a
                  // prompt terminal signal. Keep loading alive for local/restored
                  // prompts until turn_complete, turn_error, or prompt_cancelled.
                  // 再同期は transcript 状態の再構築を求めるが、プロンプトの終端シグナルではない。
                  // ローカル/復元プロンプトの読み込み中表示は、turn_complete・turn_error・prompt_cancelled
                  // のいずれかまで維持する。
                  if (maySettleToIdle()) {
                    setPromptStatus('idle');
                    clearPassiveAssistantDoneTimer(
                      passiveAssistantDoneTimerRef,
                    );
                  }
                  clearPendingTranscriptEvents();
                  resyncSnapshotPending = true;
                  // The transport cannot guarantee incremental replay. Reload
                  // the snapshot so compactedReplay/liveJournal rebuild the window.
                  // トランスポートは差分リプレイを保証できない。スナップショットを再ロードし、
                  // compactedReplay/liveJournal でウィンドウを再構築する。
                  console.warn(
                    '[DaemonSessionProvider] event stream resync (sessionId=%s, reason=%s)',
                    activeSession.sessionId,
                    typeof reason === 'string' ? reason : 'unknown',
                  );
                  resyncRequested = true;
                  nextSseConnectReason = 'state_resync';
                  session = undefined;
                  sessionRef.current = undefined;
                  hasCurrentSessionActivePromptRef.current = () => false;
                  settleCurrentSessionRestoredPromptRef.current = () => false;
                  setConnection((current) => ({
                    ...current,
                    status: 'connecting',
                    error: undefined,
                    errorStatus: resolveConnectionErrorStatus(
                      undefined,
                      current.errorStatus,
                    ),
                  }));
                  break;
                }
              }
              // session_closed with reason 'client_close' means the
              // user explicitly deleted the session. Stop the
              // reconnect loop — without this, the next iteration
              // would call createOrAttach and auto-create a new
              // session, undoing the user's delete action.
              // Other reasons (idle_timeout, last_client_detached)
              // fall through to the normal reconnect path.
              // reason が 'client_close' の session_closed は、ユーザーが明示的にセッションを削除したことを
              // 意味する。再接続ループを止める — これが無いと次の周で createOrAttach が呼ばれて新しい
              // セッションが自動作成され、ユーザーの削除操作を取り消してしまう。
              // その他の理由（idle_timeout, last_client_detached）は通常の再接続経路に進む。
              if (
                event.type === 'session_closed' &&
                (event.data as Record<string, unknown> | undefined)?.reason ===
                  'client_close'
              ) {
                userDeletedSession = true;
                const closedData = event.data as Record<string, unknown>;
                workspaceRuntimeStopped =
                  closedData.cause === 'workspace_runtime_stop';
                stopPersistenceUnconfirmed =
                  closedData.persistenceUnconfirmed === true;
                const closedSessionId = activeSession.sessionId;
                invalidateGeneratedUi(
                  activeSession,
                  workspaceRuntimeStopped ? 'runtime-stopped' : 'deleted',
                  workspaceRuntimeStopped ? null : closedSessionId,
                );
                const active = activePromptsRef.current.get(closedSessionId);
                active?.controller.abort();
                activePromptsRef.current.delete(closedSessionId);
                session = undefined;
                sessionRef.current = undefined;
                break;
              }
            } catch (error) {
              if (sessionRef.current !== activeSession) break;
              const message =
                error instanceof Error ? error.message : String(error);
              addNotice({
                severity: 'warning',
                category: 'protocol',
                operation: 'normalize_event',
                code: 'daemon.event_malformed',
                message: 'Skipped malformed daemon event',
                debugMessage: message,
                recoverable: true,
              });
              console.warn(
                '[DaemonSessionProvider] skipped malformed daemon event:',
                error,
              );
            }
          }
          trajectoryLiveStore.invalidate(activeSession, 'stream_closed');
          retryablePayloadTooLargeAttempts = 0;
          if (
            sessionRef.current !== activeSession &&
            !resyncRequested &&
            !userDeletedSession
          ) {
            clearPendingTranscriptEvents();
            clearEventStream();
            return;
          }
          // The stream ended or broke: apply any buffered transcript events now
          // so post-loop handling (and consumers reading the snapshot) see a
          // complete transcript without waiting for the scheduled flush.
          // ストリームが終了または切断された: バッファ中の transcript イベントを今すぐ適用し、ループ後の
          // 処理（およびスナップショットを読む利用側）が、予定されたフラッシュを待たずに完全な
          // transcript を見られるようにする。
          flushTranscriptSync();
          const restartRequested = eventStream.restartRequested;
          clearEventStream();
          if (workspaceRuntimeStopped) {
            runtimeStoppedOwnerRef.current = runtimeStopOwner;
            dispatchTranscriptNow({
              type: 'assistant.done',
              reason: 'cancelled',
            });
            setPromptStatus('idle');
            clearPassiveAssistantDoneTimer(passiveAssistantDoneTimerRef);
            hasCurrentSessionActivePromptRef.current = () => false;
            settleCurrentSessionRestoredPromptRef.current = () => false;
            setConnectionSynchronous((current) => ({
              ...current,
              status: 'disconnected',
              runtimeStopped: true,
              runtimeStopPersistenceUnconfirmed: stopPersistenceUnconfirmed,
              loadingTranscript: false,
              catchingUp: false,
              backgroundTurn: undefined,
              goalState: undefined,
              error: undefined,
              errorStatus: undefined,
            }));
            return;
          }
          if (restartRequested) {
            nextSseConnectReason = 'prompt_restart';
            reconnectAttempt = 0;
            skipMetadataRefresh = true;
            continue;
          }
          if (userDeletedSession) {
            // Session was explicitly closed (user deleted it). Do NOT
            // reconnect — doing so would auto-create a new session.
            // Note: we intentionally do NOT call setRestoreSessionId(undefined)
            // here because restoreSessionId is in the useEffect dependency
            // array — changing it would trigger an effect re-run that could
            // create a new session via createOrAttach.
            // セッションが明示的に閉じられた（ユーザーが削除した）。再接続してはならない — 再接続すると
            // 新しいセッションが自動作成される。
            // 注意: ここで setRestoreSessionId(undefined) を意図的に呼ばない。restoreSessionId は
            // useEffect の依存配列に入っているので、変更すると effect が再実行され、createOrAttach 経由で
            // 新しいセッションが作られうるため。
            dispatchTranscriptNow({
              type: 'assistant.done',
              reason: 'cancelled',
            });
            setPromptStatus('idle');
            clearPassiveAssistantDoneTimer(passiveAssistantDoneTimerRef);
            setConnection((current) => ({
              ...clearNonWorkspaceSessionState(current),
              status: 'disconnected',
              sessionId: undefined,
              context: undefined,
              workflowMode: undefined,
              workflowModeStatus: 'unknown',
              workflowModePending: false,
              reasoning: undefined,
              models: getWorkspaceModelsAfterSessionClear(current),
              backgroundTurn: undefined,
              finishedBackgroundTurnId: undefined,
              backgroundTurnObservedAt: undefined,
              goalState: undefined,
              error: undefined,
              errorStatus: undefined,
              missingSession: false,
              sessionArchived: undefined,
            }));
            return;
          }
          if (manualSessionClearRef.current) {
            session = undefined;
            sessionRef.current = undefined;
            hasCurrentSessionActivePromptRef.current = () => false;
            settleCurrentSessionRestoredPromptRef.current = () => false;
            return;
          }
          if (!disposed && !abort.signal.aborted && !resyncRequested) {
            void availabilityRef.current?.check();
            nextSseConnectReason = 'stream_end';
            // Keep the session handle after a normal SSE close so the next
            // subscription can resume from DaemonSessionClient.lastEventId.
            // 通常の SSE クローズの後もセッションハンドルを保持し、次の購読が
            // DaemonSessionClient.lastEventId から再開できるようにする。
            if (sessionRef.current === activeSession) {
              console.debug('[DaemonSessionProvider] SSE stream ended');
              clearPassiveAssistantDoneTimer(passiveAssistantDoneTimerRef);
              if (maySettleToIdle()) {
                // A transport close is only a safe "done" signal for passive
                // observers. When a local/restored prompt is still active, the
                // daemon may continue running while we reconnect via
                // Last-Event-ID, so keep the prompt in streaming state until a
                // real turn_complete/turn_error/prompt_cancelled arrives. The
                // daemon's live prompt state is the same authority: while it
                // reports the turn in flight, a dropped stream (proxy idle
                // timeout mid silent tool gap) must not settle the pane — the
                // resume finds no new events inside the gap to revive it
                // (#9487).
                // 通信のクローズが安全な「完了」シグナルになるのは受動的な観察者だけ。ローカル/復元
                // プロンプトがまだ実行中なら、Last-Event-ID で再接続している間もデーモンは処理を続けている
                // かもしれないので、本物の turn_complete/turn_error/prompt_cancelled が届くまでプロンプトを
                // streaming 状態のままにする。デーモンのライブなプロンプト状態も同じく権威であり、それが
                // ターン実行中と報告している間は、ストリームの切断（静かなツール実行の合間でのプロキシの
                // アイドルタイムアウト）でペインを確定させてはならない — 再開してもその合間には復帰させる
                // 新しいイベントが無いため（#9487）。
                setPromptStatus('idle');
                dispatchTranscriptNow({
                  type: 'assistant.done',
                  reason: 'stream_ended',
                });
              }
            }
            setConnection((current) => ({
              ...current,
              status: current.status === 'error' ? 'error' : 'disconnected',
              error: current.status === 'error' ? current.error : undefined,
              errorStatus: resolveConnectionErrorStatus(
                undefined,
                current.errorStatus,
              ),
            }));
          }
        } catch (error) {
          // 【補足】接続試行中のエラー処理。エラーの種類で分岐する:
          //   - 復元処理中 / セッションクローズ中 → 待ってから同じ周をやり直す
          //   - 認証失敗（401/403）→ セッションを捨ててエラー表示（再接続しない）
          //   - 終端エラー（404/410/409 archived/上限超の 413）→ セッションを捨てて切断表示
          //   - 容量不足・非対応機能など → エラー表示で終了
          //   - それ以外（ネットワーク断等）→ セッションを保持し、バックオフ後に差分再開（経路 A）
          if (runnerSession)
            trajectoryLiveStore.invalidate(runnerSession, 'stream_error');
          const restartRequested = eventStream?.restartRequested === true;
          clearEventStream();
          if (session && sessionRef.current !== session) {
            clearPendingTranscriptEvents();
            return;
          }
          if (restartRequested && !disposed && !abort.signal.aborted) {
            flushTranscriptSync();
            nextSseConnectReason = 'prompt_restart';
            reconnectAttempt = 0;
            skipMetadataRefresh = true;
            continue;
          }
          if (disposed || abort.signal.aborted) return;
          availabilityRef.current?.reportFailure(
            error,
            undefined,
            availabilityGeneration,
          );
          // The loop threw, so the in-try post-loop flush was skipped. Apply
          // buffered transcript events now: leaving them with a scheduled timer
          // would let it fire after a reconnect reset and dispatch stale events.
          // Flush (not clear) because the retriable path below resumes via
          // Last-Event-ID without resetting the store — clearing would drop
          // events the SSE client already yielded (lastSeenEventId has advanced
          // past them).
          // ループが例外を投げたので、try 内のループ後フラッシュはスキップされた。バッファ中の transcript
          // イベントを今適用する: 予約済みタイマーに任せると、再接続によるリセットの後で発火して古い
          // イベントを dispatch してしまう。クリアではなくフラッシュするのは、下の再試行可能な経路が
          // ストアをリセットせずに Last-Event-ID で再開するため — クリアすると、SSE クライアントが既に
          // 渡し終えた（lastSeenEventId がそれより先に進んだ）イベントを失ってしまう。
          flushTranscriptSync();
          const capacityRejected = isAcpChildCapacityError(error);
          const message = capacityRejected
            ? getTranslator('en')('daemon.capacity.exhausted')
            : error instanceof Error
              ? error.message
              : String(error);
          const errorStatus = extractHttpStatus(error);
          if (
            activeSessionContextRef.current?.kind === 'standalone' &&
            !standaloneCreateAttempted
          ) {
            setConnection((current) => ({
              ...current,
              standaloneSession: {
                ...current.standaloneSession,
                errorCode: getDaemonErrorCode(error),
              },
            }));
          }
          if (standaloneCreateAttempted) {
            standaloneCreateAttempted = false;
            manualSessionClearRef.current = true;
            const outcomeUnknown =
              error instanceof DaemonStandaloneCreationOutcomeUnknownError;
            setConnection((current) => ({
              ...getConnectionAfterSessionClear(
                current,
                current.sessionId,
                false,
              ),
              status: 'error',
              ...(outcomeUnknown ? { sessionId: error.sessionId } : {}),
              sessionContext: { kind: 'standalone' },
              workspaceCwd: undefined,
              standaloneSession: outcomeUnknown
                ? {
                    creationRecovery: error.recovery,
                    errorCode: getDaemonErrorCode(error.originalError),
                  }
                : {
                    errorCode:
                      error instanceof DaemonCapabilityMissingError
                        ? error.capability
                        : getDaemonErrorCode(error),
                  },
              error: message,
              errorStatus: resolveConnectionErrorStatus(
                outcomeUnknown
                  ? extractHttpStatus(error.originalError)
                  : errorStatus,
                current.errorStatus,
              ),
              missingSession: false,
              loadingTranscript: undefined,
              catchingUp: undefined,
            }));
            return;
          }
          const pendingLoad = pendingSessionLoadRef.current;
          const pendingLoadContextMatches =
            pendingLoad === undefined ||
            restoreSessionContextMatches(
              pendingLoad.sessionContext,
              activeSessionContextRef.current,
            );
          const restoreRetryDelayMs = getRestoreInProgressRetryDelayMs(error);
          const pendingLoadMatches =
            pendingLoadContextMatches &&
            (pendingLoad === undefined ||
              pendingLoad.sessionId === restoreSessionId);
          if (
            !capacityRejected &&
            autoReconnect &&
            loadingRequestedSession &&
            ((restoreRetryDelayMs !== undefined && pendingLoadMatches) ||
              (pendingLoad?.sessionId === restoreSessionId &&
                pendingLoadContextMatches &&
                isClosingSessionLoadError(
                  error,
                  !capabilities?.features.includes(CLIENT_IDENTITY_FEATURE),
                )))
          ) {
            reconnectAttempt += 1;
            const reconnectConfig = reconnectConfigRef.current;
            await delay(
              restoreRetryDelayMs ??
                getReconnectDelayMs(
                  reconnectAttempt,
                  reconnectConfig.reconnectDelayMs,
                  reconnectConfig.maxReconnectDelayMs,
                ),
              abort.signal,
            );
            if (
              pendingLoad !== undefined &&
              pendingSessionLoadRef.current !== pendingLoad
            ) {
              return;
            }
            continue;
          }
          const failedSessionId =
            session?.sessionId ??
            reconnectSessionId ??
            epochResetSessionIdRef.current;
          const isAuthFailure = isAuthFailureHttpError(error);
          const isRetryable413 = isRetryablePayloadTooLargeHttpError(error);
          if (isRetryable413) {
            retryablePayloadTooLargeAttempts += 1;
          }
          const isTerminal =
            isTerminalSessionHttpError(error) ||
            (isRetryable413 &&
              retryablePayloadTooLargeAttempts >
                MAX_RETRYABLE_PAYLOAD_TOO_LARGE_ATTEMPTS);
          if (failedSessionId && (isAuthFailure || isTerminal)) {
            locallyBoundPromptIdsRef.current.delete(failedSessionId);
            if (epochResetSessionIdRef.current === failedSessionId) {
              epochResetSessionIdRef.current = undefined;
            }
            const active = activePromptsRef.current.get(failedSessionId);
            active?.controller.abort();
            activePromptsRef.current.delete(failedSessionId);
          }
          // Retriable transport failures are not prompt terminal events. Keep
          // restored/local prompts in streaming state until the daemon sends
          // turn_complete, turn_error, or prompt_cancelled — and likewise an
          // observed turn the daemon still reports in flight: the reconnect
          // resumes into the same silent gap with no events to revive a
          // settled indicator (#9487).
          // 再試行可能な通信障害はプロンプトの終端イベントではない。復元/ローカルのプロンプトは、デーモンが
          // turn_complete・turn_error・prompt_cancelled を送るまで streaming 状態のままにする — デーモンが
          // まだ実行中と報告している観察中のターンも同様: 再接続は同じ静かな合間に戻るだけで、確定済みの
          // インジケーターを復帰させるイベントは無い（#9487）。
          clearPassiveAssistantDoneTimer(passiveAssistantDoneTimerRef);
          if (isAuthFailure || isTerminal || maySettleToIdle()) {
            setPromptStatus('idle');
          }
          if (
            pendingLoad &&
            pendingLoadContextMatches &&
            (pendingLoad.sessionId === restoreSessionId ||
              pendingLoad.sessionId === reconnectSessionId)
          ) {
            if (
              skipNextCleanupDetachSessionRef.current?.sessionId ===
              pendingLoad.sessionId
            ) {
              skipNextCleanupDetachSessionRef.current = undefined;
            }
            detachPendingRestoredSession(pendingLoad);
            pendingSessionLoadRef.current = undefined;
            if (pendingLoad.timeout !== undefined) {
              clearTimeout(pendingLoad.timeout);
            }
            pendingLoad.reject(error);
          }
          if (
            capacityRejected ||
            (session === undefined &&
              activeSessionContextRef.current?.kind === 'standalone' &&
              isSessionWriterBlockedCode(getDaemonErrorCode(error))) ||
            productContextFailure ||
            error instanceof DaemonCapabilityMissingError ||
            (session === undefined &&
              activeSessionContextRef.current?.kind !== 'workspace' &&
              activeSessionContextRef.current !== undefined &&
              isDaemonErrorExplicitlyNonRetryable(error))
          ) {
            const recoverySessionId = restoreSessionId ?? reconnectSessionId;
            setConnection((current) => ({
              ...current,
              status: 'error',
              capacityRecovery:
                capacityRejected && recoverySessionId
                  ? {
                      error,
                      sessionId: recoverySessionId,
                      sessionContext: activeSessionContextRef.current,
                      mode: restoreMode === 'load' ? 'load' : 'resume',
                    }
                  : undefined,
              error: message,
              errorStatus: resolveConnectionErrorStatus(
                errorStatus,
                current.errorStatus,
              ),
              standaloneSession:
                activeSessionContextRef.current?.kind === 'standalone'
                  ? {
                      ...current.standaloneSession,
                      errorCode:
                        error instanceof DaemonCapabilityMissingError
                          ? error.capability
                          : getDaemonErrorCode(error),
                    }
                  : undefined,
              missingSession: false,
              loadingTranscript: undefined,
              catchingUp: undefined,
            }));
            return;
          }
          if (isAuthFailure || isTerminal) {
            if (session) {
              invalidateGeneratedUi(
                session,
                isAuthFailure ? 'auth-failed' : 'deleted',
                isAuthFailure ? null : session.sessionId,
              );
            } else if (generatedUiRestoreTarget) {
              generatedUiLifecycle.invalidate({
                scopeId: generatedUiRestoreTarget.scopeId,
                ...(isAuthFailure
                  ? {}
                  : { sessionId: generatedUiRestoreTarget.sessionId }),
                reason: isAuthFailure ? 'auth-failed' : 'deleted',
              });
            }
            // Auth failures (401/403) and terminal session errors (404/410, and
            // 409 session_archived) must clear the session — the server-side
            // state is gone or inaccessible, so delta resume is impossible.
            // 認証失敗（401/403）と終端セッションエラー（404/410、および 409 session_archived）では
            // セッションをクリアしなければならない — サーバー側の状態が消えたかアクセス不能なので、
            // 差分再開は不可能。
            session = undefined;
            sessionRef.current = undefined;
            if (isAuthFailure) {
              setConnection((current) => ({
                ...clearNonWorkspaceSessionState(current),
                status: 'error',
                sessionId: undefined,
                context: undefined,
                workflowMode: undefined,
                workflowModeStatus: 'unknown',
                workflowModePending: false,
                reasoning: undefined,
                models: getWorkspaceModelsAfterSessionClear(current),
                backgroundTurn: undefined,
                finishedBackgroundTurnId: undefined,
                backgroundTurnObservedAt: undefined,
                goalState: undefined,
                error: message,
                errorStatus: resolveConnectionErrorStatus(
                  errorStatus,
                  current.errorStatus,
                ),
                missingSession: false,
                capabilities: capabilities ?? current.capabilities,
                loadingTranscript: undefined,
                catchingUp: undefined,
              }));
              return;
            }
            const missingLoadedSession =
              loadingRequestedSession &&
              isMissingSessionHttpStatus(errorStatus);
            console.warn(
              '[DaemonSessionProvider] terminal session error (sessionId=%s, status=%d, message=%s)',
              failedSessionId,
              errorStatus,
              message,
            );
            setConnection((current) => ({
              ...clearNonWorkspaceSessionState(current),
              status: 'disconnected',
              sessionId: undefined,
              context: undefined,
              workflowMode: undefined,
              workflowModeStatus: 'unknown',
              workflowModePending: false,
              reasoning: undefined,
              models: getWorkspaceModelsAfterSessionClear(current),
              backgroundTurn: undefined,
              finishedBackgroundTurnId: undefined,
              backgroundTurnObservedAt: undefined,
              goalState: undefined,
              error: message,
              errorStatus: resolveConnectionErrorStatus(
                errorStatus,
                current.errorStatus,
              ),
              // SSE errors should not create the missing-session empty state,
              // but they also must not clear one confirmed by load/heartbeat.
              // SSE のエラーで「セッションが見つからない」空状態を作るべきではないが、load/ハートビートで
              // 確認済みのその状態を消してもいけない。
              missingSession:
                missingLoadedSession || current.missingSession === true,
              sessionArchived: isSessionArchivedHttpError(error) || undefined,
              capabilities: capabilities ?? current.capabilities,
              loadingTranscript: undefined,
              catchingUp: undefined,
            }));
            return;
          } else if (
            preservingTranscriptDuringLoad &&
            session === undefined &&
            pendingLoad?.sessionId === restoreSessionId &&
            sessionRef.current?.sessionId === restoreSessionId
          ) {
            // The refresh failed before replacing the old handle. Resume its
            // SSE directly instead of retrying load and registering another
            // attachment after the caller's promise has already been rejected.
            // 再読み込みが古いハンドルを置き換える前に失敗した。呼び出し元の Promise が既に reject された
            // 後で load を再試行して別のアタッチを登録するのではなく、古いハンドルの SSE をそのまま再開する。
            session = sessionRef.current;
            reconnectSessionId = session.sessionId;
            reconnectAttempt = 0;
            skipMetadataRefresh = true;
            continue;
          } else if (isRestoreInProgressLoadError(error)) {
            setConnection((current) => ({
              ...current,
              status: 'error',
              error: message,
              errorStatus: resolveConnectionErrorStatus(
                errorStatus,
                current.errorStatus,
              ),
              missingSession: false,
              loadingTranscript: undefined,
              catchingUp: undefined,
            }));
            return;
          } else {
            // Retriable error (network failure, timeout, etc.) — preserve
            // the session so the next iteration skips the full load() and
            // goes straight to events(). DaemonSessionClient tracks
            // lastSeenEventId internally; the next SSE subscription sends
            // Last-Event-ID and the daemon serves only delta events.
            // The transcript store is NOT reset — new events append to
            // existing blocks, avoiding a full re-render.
            // 再試行可能なエラー（ネットワーク障害、タイムアウト等）— セッションを保持し、次の周では
            // 完全な load() を飛ばして直接 events() へ進む。DaemonSessionClient は lastSeenEventId を内部で
            // 追跡しており、次の SSE 購読は Last-Event-ID を送り、デーモンは差分イベントだけを返す。
            // transcript ストアはリセットしない — 新しいイベントは既存ブロックに追記され、全体の再描画を避けられる。
            console.debug(
              '[DaemonSessionProvider] retriable SSE error, preserving session for delta resume (sessionId=%s)',
              session?.sessionId,
            );
            if (eventStream) {
              nextSseConnectReason = 'transport_error';
            }
          }
          if (!autoReconnect) {
            session = undefined;
            sessionRef.current = undefined;
            setConnection((current) => ({
              ...current,
              status: 'error',
              error: message,
              errorStatus: resolveConnectionErrorStatus(
                errorStatus,
                current.errorStatus,
              ),
              missingSession: false,
            }));
            return;
          }
          setConnection((current) => ({
            ...current,
            status: 'disconnected',
            errorStatus: resolveConnectionErrorStatus(
              errorStatus,
              current.errorStatus,
            ),
            missingSession: false,
            sessionArchived: undefined,
            loadingTranscript: undefined,
          }));
        }

        if (disposed || abort.signal.aborted) return;
        if (!autoReconnect) {
          sessionRef.current = undefined;
          setConnection((current) => ({
            ...current,
            status: 'disconnected',
            loadingTranscript: undefined,
            catchingUp: undefined,
          }));
          return;
        }

        // 【補足】再接続前のバックオフ待ち。試行回数に応じて待ち時間を増やす（timing.ts の
        // getReconnectDelayMs）。reconnectAbortRef を abort するとこの待ちを即座に打ち切れる
        // （プロンプト送信時の restartEventStream から使われる）。
        reconnectAttempt += 1;
        const reconnectConfig = reconnectConfigRef.current;
        const delayMs = getReconnectDelayMs(
          reconnectAttempt,
          reconnectConfig.reconnectDelayMs,
          reconnectConfig.maxReconnectDelayMs,
        );
        setConnection((current) => ({
          ...current,
          status: 'disconnected',
          error: undefined,
        }));
        reconnectAbortRef.current?.abort();
        const reconnectAbort = new AbortController();
        reconnectAbortRef.current = reconnectAbort;
        const onEffectAbort = () => reconnectAbort.abort();
        abort.signal.addEventListener('abort', onEffectAbort, { once: true });
        await delay(delayMs, reconnectAbort.signal);
        abort.signal.removeEventListener('abort', onEffectAbort);
      }
    };

    void run();
    // 【補足】接続 effect のクリーンアップ。依存値の変化やアンマウントで呼ばれ、実行中の run() を abort する。
    // 同じアタッチのまま effect を再実行する場合（keepSessionForNextEffect）はセッションを維持し、
    // それ以外では保留中ロードの reject とデーモンからの detach（クライアント登録解除）を行う。
    return () => {
      const isUnmounting = !mountedRef.current;
      const session = isUnmounting
        ? (sessionRef.current ?? runnerSession)
        : runnerSession;
      if (session) trajectoryLiveStore.invalidate(session, 'stream_closed');
      disposed = true;
      unsubscribeGeneratedUiRevocation?.();
      abort.abort();
      const ownsCurrentSession =
        session !== undefined && sessionRef.current === session;
      const ownsEmptyState =
        session === undefined && sessionRef.current === undefined;
      const keepSessionForNextEffect =
        ownsCurrentSession &&
        (session === skipNextCleanupDetachSessionRef.current ||
          sessionContextResolutionErrorRef.current !== undefined);
      if (
        ownsCurrentSession &&
        sessionContextResolutionErrorRef.current !== undefined
      ) {
        contextErrorPreservedSessionRef.current = session;
        contextErrorPreservedProductContextRef.current =
          activeSessionContextRef.current;
      } else if (contextErrorPreservedSessionRef.current === session) {
        contextErrorPreservedSessionRef.current = undefined;
        contextErrorPreservedProductContextRef.current = undefined;
      }
      if (ownsCurrentSession || ownsEmptyState) {
        if (!keepSessionForNextEffect || isUnmounting || !session) {
          trajectoryLiveStore.clear();
        }
        // A same-attachment effect restart must flush events already yielded by
        // the SSE client, because its resume cursor has advanced past them.
        // 同じアタッチでの effect 再起動では、SSE クライアントが既に渡し終えたイベントをフラッシュしなければ
        // ならない。再開カーソルはそれらより先に進んでいるため。
        flushTranscriptSync();
      } else {
        // A replacement attachment owns the store now. Never let the old
        // runner's pending macrotask append its buffered events to that owner.
        // 今は置き換え後のアタッチがストアを所有している。古い実行の保留中マクロタスクが、
        // バッファしたイベントをその新しい所有者に追記することを決して許さない。
        clearPendingTranscriptEvents();
      }
      if (ownsCurrentSession && (!keepSessionForNextEffect || isUnmounting)) {
        hasCurrentSessionActivePromptRef.current = () => false;
        settleCurrentSessionRestoredPromptRef.current = () => false;
        setPromptStatus('idle');
        clearPassiveAssistantDoneTimer(passiveAssistantDoneTimerRef);
      }
      if (
        effectPendingSessionLoad !== undefined &&
        pendingSessionLoadRef.current === effectPendingSessionLoad &&
        (ownsCurrentSession || ownsEmptyState) &&
        (!keepSessionForNextEffect || isUnmounting)
      ) {
        detachPendingRestoredSession(pendingSessionLoadRef.current);
        if (pendingSessionLoadRef.current.timeout !== undefined) {
          clearTimeout(pendingSessionLoadRef.current.timeout);
        }
        pendingSessionLoadRef.current.reject(
          new DOMException('Session load interrupted by cleanup', 'AbortError'),
        );
        pendingSessionLoadRef.current = undefined;
      }
      if (isUnmounting) {
        detachPendingRestoredSession(pendingSessionLoadRef.current);
      }
      const adapterOwnedSession =
        session !== undefined && adapterOwnedSessions.has(session);
      if (
        ownsCurrentSession &&
        (!keepSessionForNextEffect || isUnmounting) &&
        (adapterOwnedSession || session.clientId)
      ) {
        if (adapterOwnedSession) {
          void session.detach().catch((err) => {
            console.warn('[DaemonSessionProvider] detach failed:', err);
          });
        } else {
          void detachDaemonClient({
            baseUrl: resolvedBaseUrl!,
            token: resolvedToken,
            sessionId: session.sessionId,
            clientId: session.clientId,
          }).catch((err) => {
            const state = findDaemonAvailability(
              resolvedBaseUrl!,
              resolvedToken,
            )?.getSnapshot();
            if (state === undefined || state === 'available') {
              console.warn('[DaemonSessionProvider] detach failed:', err);
            }
          });
        }
      }
      if (ownsCurrentSession && (!keepSessionForNextEffect || isUnmounting)) {
        sessionRef.current = undefined;
      }
    };
  }, [
    autoConnect,
    autoReconnect,
    generatedUiLifecycle,
    invalidateGeneratedUi,
    prefetchGitBranch,
    prefetchSkills,
    turnNotifications,
    resolvedBaseUrl,
    resolvedToken,
    resolveSessionClient,
    resolveGeneratedUiScope,
    sessionEffectContext,
    hasSessionAdapter,
    sessionContextResolutionError,
    modelServiceId,
    sessionScope,
    maxQueued,
    maxBlocks,
    maxRetainedBytes,
    store,
    turnNavigationStore,
    trajectoryLiveStore,
    restoreSessionId,
    restoreSessionContext,
    restoreMode,
    restoreSessionNonce,
    attachSessionNonce,
    newSessionNonce,
    legacyClientIdDependency,
    shouldDeferInitialSessionCreation,
    clearNotices,
    addNotice,
    dismissNotice,
    publishPromptSettlement,
    setConnectionSynchronous,
  ]);

  // 【補足】ハートビート effect。接続済みかつデーモンが client_heartbeat に対応している場合に、
  // heartbeatIntervalMs ごとに session.heartbeat() を送る。heartbeatFailureThreshold 回連続で失敗したら:
  //   - 401/403（認証失敗）→ status 'error' にしてセッションを破棄
  //   - 404/410（セッション消失）→ 'disconnected' にしてセッションを破棄（manualSessionClear で再作成を抑止）
  //   - その他 → 'disconnected' 表示のみ（成功すれば 'connected' に戻す）
  useEffect(() => {
    if (
      availability !== 'available' ||
      !heartbeatSupportedRef.current ||
      connection.status !== 'connected' ||
      heartbeatIntervalMs <= 0 ||
      heartbeatFailureThreshold <= 0 ||
      !connection.sessionId
    ) {
      return undefined;
    }
    let disposed = false;
    const timer = setInterval(() => {
      const session = sessionRef.current;
      if (!session) return;
      if (heartbeatFailureStateRef.current.session !== session) {
        heartbeatFailureStateRef.current = {
          session,
          consecutiveFailures: 0,
        };
      }
      const heartbeatFailureState = heartbeatFailureStateRef.current;
      session
        .heartbeat()
        .then(() => {
          if (
            disposed ||
            sessionRef.current !== session ||
            heartbeatFailureStateRef.current !== heartbeatFailureState
          ) {
            return;
          }
          if (
            heartbeatFailureState.consecutiveFailures >=
            heartbeatFailureThreshold
          ) {
            setConnection((current) =>
              current.sessionId === session.sessionId
                ? {
                    ...current,
                    status: 'connected',
                    error: undefined,
                    errorStatus: undefined,
                  }
                : current,
            );
          }
          heartbeatFailureState.consecutiveFailures = 0;
          heartbeatFailureState.lastHttpError = undefined;
        })
        .catch((error: unknown) => {
          if (
            disposed ||
            sessionRef.current !== session ||
            heartbeatFailureStateRef.current !== heartbeatFailureState
          ) {
            return;
          }
          heartbeatFailureState.consecutiveFailures += 1;
          const message =
            error instanceof Error ? error.message : 'Session heartbeat failed';
          const thisErrorStatus = extractHttpStatus(error);
          if (thisErrorStatus !== undefined) {
            const lastStatus = heartbeatFailureState.lastHttpError?.status;
            heartbeatFailureState.lastHttpError = {
              status:
                resolveConnectionErrorStatus(thisErrorStatus, lastStatus) ??
                thisErrorStatus,
              message: isMissingSessionHttpStatus(lastStatus)
                ? (heartbeatFailureState.lastHttpError?.message ?? message)
                : message,
            };
          }
          if (
            heartbeatFailureState.consecutiveFailures <
            heartbeatFailureThreshold
          ) {
            return;
          }
          const errorStatus = heartbeatFailureState.lastHttpError?.status;
          const effectiveMessage =
            heartbeatFailureState.lastHttpError?.message ?? message;
          const authFailure =
            errorStatus !== undefined &&
            AUTH_FAILURE_HTTP_STATUSES.has(errorStatus);
          const missingSession = isMissingSessionHttpStatus(errorStatus);
          if (authFailure || missingSession) {
            invalidateGeneratedUi(
              session,
              authFailure ? 'auth-failed' : 'deleted',
              authFailure ? null : session.sessionId,
            );
            trajectoryLiveStore.invalidate(
              session,
              authFailure ? 'auth_failure' : 'session_missing',
            );
            const deadSessionId = session.sessionId;
            if (missingSession) {
              console.warn(
                '[DaemonSessionProvider] heartbeat detected missing session (sessionId=%s, status=%d)',
                deadSessionId,
                errorStatus,
              );
            } else {
              console.warn(
                '[DaemonSessionProvider] heartbeat auth failure (sessionId=%s, status=%d)',
                deadSessionId,
                errorStatus,
              );
            }
            locallyBoundPromptIdsRef.current.delete(deadSessionId);
            const active = activePromptsRef.current.get(deadSessionId);
            active?.controller.abort();
            activePromptsRef.current.delete(deadSessionId);
            clearPassiveAssistantDoneTimer(passiveAssistantDoneTimerRef);
            setPromptStatus('idle');
            if (sessionRef.current === session) {
              if (missingSession) {
                manualSessionClearRef.current = true;
              }
              sessionRef.current = undefined;
            }
          }
          setConnection((current) =>
            current.sessionId === session.sessionId
              ? {
                  ...(authFailure || missingSession
                    ? clearNonWorkspaceSessionState(current)
                    : current),
                  status: authFailure ? 'error' : 'disconnected',
                  error: effectiveMessage,
                  errorStatus: resolveConnectionErrorStatus(
                    errorStatus,
                    current.errorStatus,
                  ),
                  missingSession,
                  ...(authFailure || missingSession
                    ? {
                        sessionId: undefined,
                        context: undefined,
                        workflowMode: undefined,
                        workflowModeStatus: 'unknown',
                        workflowModePending: false,
                        reasoning: undefined,
                        models: getWorkspaceModelsAfterSessionClear(current),
                        backgroundTurn: undefined,
                        finishedBackgroundTurnId: undefined,
                        backgroundTurnObservedAt: undefined,
                        goalState: undefined,
                        loadingTranscript: undefined,
                        catchingUp: undefined,
                      }
                    : {}),
                }
              : current,
          );
        });
    }, heartbeatIntervalMs);
    return () => {
      disposed = true;
      clearInterval(timer);
    };
  }, [
    connection.sessionId,
    connection.status,
    heartbeatFailureThreshold,
    heartbeatIntervalMs,
    invalidateGeneratedUi,
    trajectoryLiveStore,
    availability,
  ]);

  // 【補足】HTTP でプロンプトが受け付けられて promptId が判明した後に呼ばれ、その ID が判明する前に
  // 既に届いていた終端イベント（replayedTurnEvents）があれば、それでプロンプトを完了させる。
  const settleAdmittedPrompt = useCallback(
    (owner: DaemonSessionClient, promptId: string) => {
      const active = activePromptsRef.current.get(owner.sessionId);
      if (active?.promptId !== promptId) return;
      const terminal = active.replayedTurnEvents?.get(promptId);
      delete active.replayedTurnEvents;
      if (terminal) {
        settleActivePromptFromTurnEvent(
          activePromptsRef.current,
          settledPromptsRef.current,
          owner.sessionId,
          terminal,
          store,
          setPromptStatus,
          passiveAssistantDoneTimerRef,
          { requireBoundPromptId: true, transcriptAlreadyApplied: true },
        );
        turnNotifications.observe(owner, terminal, true);
      }
    },
    [store, turnNotifications],
  );

  // 【補足】子コンポーネントへ提供するアクション群（プロンプト送信、キャンセル、セッション切り替え等）。
  // 実装は ./actions.ts の createDaemonSessionActions にあり、ここではその依存（ref やコールバック）を
  // 注入している（Java でいうコンストラクタインジェクションに近い）。ref を渡すことで、
  // アクション側は常に最新の値を参照でき、actions オブジェクト自体は作り直さずに済む。
  const actions = useMemo<DaemonSessionActions>(
    () =>
      createDaemonSessionActions({
        getSessionAdapter: () => sessionAdapterRef.current,
        getClient: () => workspaceClientRef.current,
        getPromptStatus: () => promptStatusRef.current,
        store,
        sessionRef,
        activePromptsRef,
        settledPromptsRef,
        pendingSessionLoadRef,
        pendingSessionLoadIdRef,
        sessionConfigGeneration: sessionConfigGenerationRef.current,
        sessionRecoveryGeneration: sessionRecoveryGenerationRef.current,
        heartbeatSupportedRef,
        manualSessionClearRef,
        skipNextCleanupDetachSessionRef,
        passiveAssistantDoneTimerRef,
        daemonActivePromptRef,
        hasSessionActivePrompt: () =>
          hasCurrentSessionActivePromptRef.current(),
        settleRestoredActivePrompt: () =>
          settleCurrentSessionRestoredPromptRef.current(),
        flushTranscript: () => flushCurrentTranscriptRef.current(),
        getEventDetailMode: () => subagentTranscriptModeRef.current,
        resetCurrentSessionActivePrompt: () => {
          hasCurrentSessionActivePromptRef.current = () => false;
          settleCurrentSessionRestoredPromptRef.current = () => false;
        },
        restartEventStream: (sessionId: string) => {
          const eventStream = eventStreamRef.current;
          if (eventStream?.sessionId === sessionId) {
            // Live stream: restart it only in the opt-in prompt-restart mode.
            // ストリームが生きている場合: オプトインの prompt-restart モードのときだけ再起動する。
            if (!restartEventStreamOnPrompt) return;
            eventStream.restartRequested = true;
            eventStream.controller.abort();
            return;
          }
          // The stream is already down (reconnecting with backoff): a prompt
          // was submitted, so skip the remaining wait and rebuild the SSE
          // immediately so the response events land without the backoff delay.
          // ストリームが既に切れている（バックオフしながら再接続中）: プロンプトが送信されたので、残りの
          // 待ち時間を飛ばして SSE を即座に張り直し、応答イベントがバックオフの遅延なしに届くようにする。
          if (sessionRef.current?.sessionId === sessionId) {
            reconnectAbortRef.current?.abort();
          }
        },
        getCreateSessionRequest: () => ({
          ...createSessionRequestRef.current,
          sessionScope: 'thread',
          workspaceCwd:
            activeWorkspaceCwdRef.current ?? sessionRef.current?.workspaceCwd,
        }),
        createDetachedSession: (
          workspaceCwd?: string,
          overrides?: Pick<
            CreateSessionRequest,
            | 'approvalMode'
            | 'sourceType'
            | 'worktree'
            | 'branch'
            | 'startupConfig'
          >,
        ) => {
          const client =
            workspaceClientRef.current ??
            createDaemonClient({
              baseUrl: resolvedBaseUrl!,
              token: resolvedToken,
            });
          const request = {
            ...createSessionRequestRef.current,
            sessionScope: 'thread' as const,
            workspaceCwd:
              workspaceCwd ??
              activeWorkspaceCwdRef.current ??
              sessionRef.current?.workspaceCwd,
            ...(overrides?.approvalMode !== undefined
              ? { approvalMode: overrides.approvalMode }
              : {}),
            ...(overrides?.sourceType !== undefined
              ? { sourceType: overrides.sourceType }
              : {}),
            ...(overrides?.worktree !== undefined
              ? { worktree: overrides.worktree }
              : {}),
            ...(overrides?.branch !== undefined
              ? { branch: overrides.branch }
              : {}),
            ...(overrides?.startupConfig
              ? { startupConfig: overrides.startupConfig }
              : {}),
          };
          const requestClientId = clientId
            ? clientIdRef.current
            : getStableClientId(undefined);
          return DaemonSessionClient.createOrAttach(
            client,
            request,
            requestClientId,
          ).then((owner) => {
            const ownerContext = daemonClientSessionContext(owner);
            return ownerContext
              ? turnNotifications.remember(owner, ownerContext)
              : owner;
          });
        },
        createDetachedStandaloneSession: (overrides) => {
          const adapter = sessionAdapterRef.current;
          const client = resolveSessionClient();
          const approvalMode = resolveStandaloneApprovalMode(
            overrides?.approvalMode ??
              createSessionRequestRef.current?.approvalMode,
          );
          const modelServiceId =
            overrides?.modelServiceId ??
            createSessionRequestRef.current?.modelServiceId;
          const startupConfig = overrides?.startupConfig;
          const createOptions: CreateStandaloneSessionOptions = {
            ...(startupConfig
              ? { startupConfig }
              : modelServiceId !== undefined
                ? { modelServiceId }
                : {}),
            ...(approvalMode !== undefined ? { approvalMode } : {}),
          };
          const created = adapter
            ? adapter.create(client, createOptions, DaemonSessionClient)
            : DaemonSessionClient.createStandalone(client, createOptions);
          return created.then((owner) => {
            if (adapter) adapterOwnedSessionsRef.current.add(owner);
            return turnNotifications.remember(owner, { kind: 'standalone' });
          });
        },
        restoreDetachedWorktreeSession: (sessionId, workspaceCwd) => {
          const client =
            workspaceClientRef.current ??
            createDaemonClient({
              baseUrl: resolvedBaseUrl!,
              token: resolvedToken,
            });
          const capabilities = connectionRef.current.capabilities;
          const requestClientId = legacyClientIdDependency
            ? clientIdRef.current
            : getStableClientId(undefined, sessionId);
          return DaemonSessionClient.restoreWorktree(
            client,
            sessionId,
            {
              workspaceCwd,
              timeoutMs:
                resolveSessionRestoreTimeouts(capabilities).requestTimeoutMs,
              ...(sessionSourceTypeRef.current !== undefined
                ? { sourceType: sessionSourceTypeRef.current }
                : {}),
              ...(subagentTranscriptModeRef.current === 'summary'
                ? {
                    liveReplayMode: 'summary' as const,
                    compactedReplayMode: 'summary' as const,
                  }
                : {}),
              ...(historyPageSizeRef.current !== undefined &&
              capabilities?.features.includes(
                SESSION_TRANSCRIPT_PAGINATION_FEATURE,
              )
                ? { historyPageSize: historyPageSizeRef.current }
                : {}),
            },
            requestClientId,
          ).then((owner) =>
            turnNotifications.remember(owner, {
              kind: 'workspace',
              cwd: owner.workspaceCwd,
            }),
          );
        },
        getDefaultSessionContext: () => {
          const error = sessionContextResolutionErrorRef.current;
          if (error !== undefined) throw new Error(error);
          return resolvedSessionContextRef.current;
        },
        getConnection: () => connectionRef.current,
        addNotice,
        setConnection,
        setPromptStatus: (update) => {
          setPromptStatus(update);
        },
        setRestoreSessionId,
        setRestoreSessionContext,
        setRestoreMode,
        setRestoreSessionNonce,
        setAttachSessionNonce,
        setNewSessionNonce,
        clearLiveJournalRepair: () => {
          liveJournalRepairRef.current?.controller?.abort();
          liveJournalRepairRef.current = undefined;
        },
        onGeneratedUiInvalidated: invalidateGeneratedUi,
        onPromptSettled: publishPromptSettlement,
        // 【補足】プロンプトがデーモンに受け付けられたときのコールバック。promptId をローカルにバインドし、
        // 楽観的に表示済みのユーザーブロックへ promptId を付与し、通知・ターンナビゲーションに記録する。
        onPromptAdmitted: (owner, admission) => {
          bindPrompt(
            locallyBoundPromptIdsRef.current,
            owner.sessionId,
            admission.promptId,
          );
          if (sessionRef.current === owner) {
            if (admission.blockId) {
              const snapshot = store.getSnapshot();
              store.reset({
                ...snapshot,
                retainedBytes: undefined,
                blocks: snapshot.blocks.map((block) =>
                  block.id === admission.blockId &&
                  block.kind === 'user' &&
                  (block.promptId === undefined ||
                    block.promptId === admission.promptId)
                    ? { ...block, promptId: admission.promptId }
                    : block,
                ),
              });
            }
            turnNotifications.admit(owner, admission.promptId, admission.label);
          }
          if (
            sessionRef.current === owner &&
            turnNavigationStore.getSnapshot().sessionId === owner.sessionId
          ) {
            turnNavigationStore.recordPromptAdmitted(admission);
          }
          settleAdmittedPrompt(owner, admission.promptId);
        },
        onContinuationAdmitted: (owner, promptId) => {
          turnNotifications.admit(owner, promptId);
          settleAdmittedPrompt(owner, promptId);
        },
        onPromptRemoved: (owner, promptId, sessionId) => {
          unbindPrompt(
            locallyBoundPromptIdsRef.current,
            sessionId ?? owner.sessionId,
            promptId,
          );
          if (sessionId === undefined && sessionRef.current === owner)
            turnNotifications.remove(owner, promptId);
          if (
            sessionId === undefined &&
            sessionRef.current === owner &&
            turnNavigationStore.getSnapshot().sessionId === owner.sessionId
          ) {
            turnNavigationStore.recordPromptRemoved(promptId);
          }
        },
      }),
    [
      addNotice,
      invalidateGeneratedUi,
      clientId,
      legacyClientIdDependency,
      resolvedBaseUrl,
      publishPromptSettlement,
      resolvedToken,
      resolveSessionClient,
      restartEventStreamOnPrompt,
      settleAdmittedPrompt,
      turnNotifications,
      store,
      turnNavigationStore,
    ],
  );
  repairReloadRef.current = actions.reloadSession;
  refreshModelsRef.current = actions.refreshModels;
  // 【補足】プロンプトが idle に戻ったら、保留中の live-journal 修復を試みる。
  useEffect(() => {
    if (promptStatus !== 'idle') return;
    queueMicrotask(() => tryLiveJournalRepairRef.current?.());
  }, [promptStatus]);
  // 【補足】過去の transcript を 1 ページ読み込んで先頭に追加する（DaemonTranscriptHistory.loadMore の実体）。
  // 手順:
  //   1. 読み込み中・セッション不一致・hasMore=false なら何もしない（force 時はエラーラッチを解除して再試行）
  //   2. cursor または beforeRecordId で getTranscriptPage を呼ぶ
  //   3. 取得中にトリミングで世代番号が変わっていたらページを捨てる
  //   4. イベントを UI イベントに変換し materializeTranscriptHistory で受け入れ判定
  //   5. 受け入れ可なら applyTranscriptHistory を store.reset で適用し、次のアンカーを更新
  //   6. 失敗時は 5xx/408/429/非 HTTP エラーなら再試行可能、それ以外は paginationError をラッチ
  const loadMoreTranscript = useCallback(
    async (options?: { force?: boolean }) => {
      const history = transcriptHistoryRef.current;
      const activeSession = sessionRef.current;
      if (
        history.loading ||
        !activeSession ||
        activeSession.sessionId !== history.sessionId
      ) {
        return;
      }
      if (history.paginationError) {
        if (options?.force !== true) {
          return;
        }
        // A fail-closed trim can drop both anchors. With neither cursor nor
        // beforeRecordId, the daemon defaults the request to the journal's
        // oldest page, which would be prepended below the window and re-stamp
        // a bogus anchor. Refuse to re-arm anchor-less; the affordance stays
        // closed until a later trim re-establishes an anchor.
        // fail-closed のトリミングは両方のアンカーを落とすことがある。cursor も beforeRecordId も無いと、
        // デーモンはリクエストを journal の最古のページとして扱い、それがウィンドウの下に先頭追加されて
        // 偽のアンカーが刻印されてしまう。アンカー無しでの再開は拒否し、後のトリミングでアンカーが
        // 再確立されるまで導線は閉じたままにする。
        if (
          history.beforeRecordId === undefined &&
          history.cursor === undefined
        ) {
          return;
        }
        // The failed page's cursor was never advanced, so clearing the
        // latched error retries that exact page.
        // 失敗したページの cursor は進めていないので、ラッチしたエラーを解除すればまさにそのページを再試行する。
        history.paginationError = false;
        history.hasMore = true;
      } else if (!history.hasMore) {
        return;
      }

      history.loading = true;
      setTranscriptHistoryState({
        hasMore: true,
        loading: true,
        capacityReached: false,
        paginationError: false,
      });
      const fetchPaginationGeneration = paginationGenerationRef.current;
      let terminalFailure = false;
      try {
        const page = await activeSession.getTranscriptPage({
          ...(subagentTranscriptModeRef.current === 'summary'
            ? { compactedReplayMode: 'summary' as const }
            : {}),
          ...(history.cursor !== undefined
            ? { cursor: history.cursor }
            : history.beforeRecordId !== undefined
              ? { beforeRecordId: history.beforeRecordId }
              : {}),
          limit: historyPageSizeRef.current ?? 100,
          clientId: activeSession.clientId,
        });
        if (
          sessionRef.current !== activeSession ||
          transcriptHistoryRef.current !== history
        ) {
          return;
        }
        if (paginationGenerationRef.current !== fetchPaginationGeneration) {
          // A retention trim re-anchored pagination while this page was in
          // flight. The page was fetched against the stale anchor; merging it
          // would advance the anchor below the evicted band and make the
          // evicted-but-persisted records unreachable. Drop it without
          // mutating pagination state — every record it carries is older
          // than the new anchor and will be re-served by the next fetch.
          // このページの取得中に、保持のトリミングがページングのアンカーを付け直した。このページは古い
          // アンカーに対して取得したもので、マージすると追い出し範囲より下にアンカーが進み、追い出された
          // （が永続化済みの）レコードに到達できなくなる。ページング状態を変更せずに捨てる — 含まれる
          // レコードはすべて新しいアンカーより古く、次の取得で再び返される。
          history.loading = false;
          setTranscriptHistoryState({
            hasMore: history.hasMore,
            loading: false,
            capacityReached: history.capacityReached,
            paginationError: history.paginationError,
          });
          return;
        }
        if (page.partial || page.replayError) {
          terminalFailure = true;
          throw new Error(
            page.replayError ??
              'Earlier session history was only partially read',
          );
        }

        const replayOpts = {
          ...eventOptionsRef.current,
          suppressOwnUserEcho: false,
        };
        const nextBeforeRecordId = page.events
          .map(getPersistedReplayRecordId)
          .find((recordId): recordId is string => recordId !== undefined);
        const uiEvents: DaemonUiEvent[] = [];
        for (const replayEvent of page.events) {
          try {
            const transcriptEvents = filterDaemonUiEventsForTranscript(
              replayEvent,
              normalizeAndFilterEvent(
                replayEvent,
                activeSession.clientId,
                replayOpts,
                setConnection,
                { updateConnection: false },
              ),
              addNotice,
              dismissNotice,
            );
            uiEvents.push(
              ...(subagentTranscriptModeRef.current === 'summary'
                ? projectMainTranscriptEvents(transcriptEvents)
                : transcriptEvents),
            );
          } catch (error) {
            const message =
              error instanceof Error ? error.message : String(error);
            addNotice({
              severity: 'warning',
              category: 'protocol',
              operation: 'normalize_event',
              code: 'daemon.replay_event_malformed',
              message: 'Skipped malformed history event',
              debugMessage: message,
              recoverable: true,
            });
            console.warn(
              '[DaemonSessionProvider] skipped malformed history event:',
              error,
            );
          }
        }
        const admission =
          uiEvents.length > 0
            ? materializeTranscriptHistory(
                store.getSnapshot(),
                uiEvents,
                maxBlocks,
              )
            : undefined;
        if (admission && !admission.admitted) {
          if (admission.impossible) {
            // A page that alone exceeds the whole window (block count or
            // byte budget) can never be admitted in any occupancy state.
            // Surface a terminal pagination failure instead of a re-openable
            // capacity latch — otherwise every later trim would re-offer the
            // same doomed page, and everything older than it would stay
            // unreachable with no terminal signal.
            // 単独でウィンドウ全体（ブロック数またはバイト予算）を超えるページは、どの占有状態でも
            // 受け入れられない。再オープン可能な容量ラッチではなく、終端のページング失敗として表示する —
            // そうしないと以後のトリミングのたびに同じ見込みの無いページを再提示し、それより古いものは
            // 終端の通知も無く到達不能のままになる。
            history.rejectedPage = undefined;
            terminalFailure = true;
            throw new Error(
              'Earlier history page exceeds the transcript retention window',
            );
          }
          history.hasMore = false;
          history.loading = false;
          history.capacityReached = true;
          // Remember the rejected page's footprint: the eviction re-open
          // must only fire once enough capacity has been freed for THIS page
          // to be admitted, or streaming trims churn fetch/reject/re-render.
          // 拒否したページの大きさを記録する: 追い出しによる再オープンは、「この」ページが受け入れられる
          // だけの容量が空いたときにだけ発火しなければならない。そうしないとストリーミング中のトリミングで
          // 取得/拒否/再描画が繰り返される。
          history.rejectedPage = {
            blocks: admission.pageBlocks,
            bytes: admission.pageBytes,
          };
          setTranscriptHistoryState({
            hasMore: false,
            loading: false,
            capacityReached: true,
            paginationError: false,
          });
          return;
        }
        const historyMaterialization = admission?.admitted
          ? admission.materialization
          : undefined;
        if (historyMaterialization) {
          history.rejectedPage = undefined;
          store.reset(
            applyTranscriptHistory(store.getSnapshot(), historyMaterialization),
          );
          const repair = liveJournalRepairRef.current;
          if (repair?.sessionId === activeSession.sessionId) {
            repair.checkpoint = applyTranscriptHistory(
              repair.checkpoint,
              historyMaterialization,
            );
          }
        }
        const { blocks } = store.getSnapshot();
        const hasCapacity =
          blocks.length < maxBlocks || blocks.some(isEvictableModLog);
        history.capacityReached = page.hasMore && !hasCapacity;
        history.cursor =
          nextBeforeRecordId === undefined ? page.nextCursor : undefined;
        history.beforeRecordId = nextBeforeRecordId;
        history.hasMore = page.hasMore && hasCapacity;
        history.persistedReachable = page.hasMore;
        history.loading = false;
        setTranscriptHistoryState({
          hasMore: history.hasMore,
          loading: false,
          capacityReached: history.capacityReached,
          paginationError: false,
        });
      } catch (error) {
        if (
          sessionRef.current !== activeSession ||
          transcriptHistoryRef.current !== history
        ) {
          return;
        }
        if (paginationGenerationRef.current !== fetchPaginationGeneration) {
          // A retention trim re-anchored — or the fail-closed branch dropped —
          // the pagination anchor while this fetch was in flight. Restoring
          // `hasMore` here would revive the load-older affordance in the
          // anchor-less state the fail-closed branch just closed, and the next
          // fetch (no cursor, no beforeRecordId) would default to the oldest
          // page and corrupt the anchor. Leave the fail-closed state intact.
          // この取得中に、保持のトリミングがページングのアンカーを付け直した — あるいは fail-closed 分岐が
          // アンカーを落とした。ここで `hasMore` を戻すと、fail-closed 分岐が閉じたばかりのアンカー無し状態で
          // 「古い履歴を読む」導線が復活し、次の取得（cursor も beforeRecordId も無し）が最古のページを既定と
          // してアンカーを壊してしまう。fail-closed の状態はそのまま残す。
          history.loading = false;
          setTranscriptHistoryState({
            hasMore: history.hasMore,
            loading: false,
            capacityReached: history.capacityReached,
            paginationError: history.paginationError,
          });
          return;
        }
        const retryable =
          !terminalFailure &&
          (!(error instanceof DaemonHttpError) ||
            error.status >= 500 ||
            error.status === 408 ||
            error.status === 429);
        history.hasMore = retryable;
        history.loading = false;
        history.capacityReached = false;
        history.paginationError = !retryable;
        setTranscriptHistoryState({
          hasMore: retryable,
          loading: false,
          capacityReached: false,
          paginationError: !retryable,
        });
        if (retryable) {
          addNotice({
            severity: 'warning',
            category: 'user_action',
            operation: 'load_session',
            code: 'daemon.transcript_history.failed',
            message: 'Failed to load earlier session history',
            debugMessage:
              error instanceof Error ? error.message : String(error),
            recoverable: retryable,
          });
        }
        throw error;
      } finally {
        tryLiveJournalRepairRef.current?.();
      }
    },
    [addNotice, dismissNotice, maxBlocks, store],
  );
  const transcriptHistoryValue = useMemo<DaemonTranscriptHistory>(() => {
    const active =
      connection.sessionId === transcriptHistoryRef.current.sessionId &&
      sessionRef.current?.sessionId === transcriptHistoryRef.current.sessionId;
    return {
      hasMore: active && transcriptHistoryState.hasMore,
      loading: active && transcriptHistoryState.loading,
      capacityReached: active && transcriptHistoryState.capacityReached,
      paginationError: active && transcriptHistoryState.paginationError,
      loadMore: loadMoreTranscript,
    };
  }, [connection.sessionId, loadMoreTranscript, transcriptHistoryState]);
  // 【補足】下の「制御されたセッション（controlled session）」effect が最後に処理した sessionId /
  // 文脈 / clientId。初期値 UNHANDLED_SESSION は「まだ一度も処理していない」ことを表す。
  // `typeof UNHANDLED_SESSION` は値から型を取り出す TS の型演算子（unique symbol 型になる）。
  const lastHandledSessionIdRef = useRef<
    string | undefined | typeof UNHANDLED_SESSION
  >(UNHANDLED_SESSION);
  const lastHandledSessionContextRef = useRef<
    DaemonProductSessionContext | undefined
  >(undefined);
  const lastHandledClientIdRef = useRef<string | undefined>(undefined);

  // 【補足】「制御されたセッション」effect: ホストが props.sessionId を変えたとき（サイドバーでの
  // セッション切り替え等）に、actions.loadSession（新しい ID）または actions.clearSession（ID が消えた）
  // を呼んでセッションを切り替える。同じ値を二重に処理しないよう lastHandled* と比較する。
  useEffect(() => {
    if (sessionContextResolutionError) return;
    const targetSessionContext =
      resolvedSessionContext ??
      // A failed controlled load leaves the target's workspace on the
      // connection for error rendering; never feed it back into the next
      // workspace-less switch.
      // 制御されたロードが失敗すると、エラー表示のために対象のワークスペースが接続状態に残る。
      // それを次のワークスペース指定なしの切り替えに決して戻し入れない。
      (connectionRef.current.error
        ? undefined
        : connectionRef.current.sessionContext);
    if (
      lastHandledSessionIdRef.current === sessionId &&
      sessionContextKey(lastHandledSessionContextRef.current) ===
        sessionContextKey(targetSessionContext) &&
      lastHandledClientIdRef.current === clientId
    ) {
      return;
    }
    lastHandledSessionIdRef.current = sessionId;
    lastHandledSessionContextRef.current = targetSessionContext;
    lastHandledClientIdRef.current = clientId;

    const currentSessionId = connectionRef.current.sessionId;
    if (
      sessionId === currentSessionId &&
      sessionContextKey(targetSessionContext) ===
        sessionContextKey(connectionRef.current.sessionContext) &&
      !connectionRef.current.standaloneSession?.creationRecovery
    ) {
      return;
    }
    setRestoreSessionContext(targetSessionContext);

    const request = sessionId
      ? actions.loadSession(sessionId, {
          ...(targetSessionContext !== undefined
            ? { sessionContext: targetSessionContext }
            : {}),
        })
      : currentSessionId
        ? actions.clearSession()
        : undefined;

    if (!request) return;

    void request.catch((error: unknown) => {
      console.warn(
        '[DaemonSessionProvider] controlled session transition failed:',
        error,
      );
    });
  }, [
    actions,
    clientId,
    resolvedSessionContext,
    sessionContextResolutionError,
    sessionId,
  ]);

  // 【補足】セッション所有者ガード。非同期処理の開始時に capture() しておき、完了時に isCurrent() で
  // 「まだ同じセッション（と同じ回復世代）か」を確認するためのもの。古い応答で UI を上書きしないために使う。
  const ownerGuardValue = useMemo<DaemonSessionOwnerGuard>(
    () => ({
      capture: (options) => {
        const session = sessionRef.current;
        const includeRecovery = options?.includeRecovery === true;
        const recoveryGeneration = session
          ? sessionRecoveryGenerationRef.current.get(session)
          : undefined;
        return {
          isCurrent: () =>
            sessionRef.current === session &&
            (!includeRecovery ||
              (session !== undefined &&
                sessionRecoveryGenerationRef.current.get(session) ===
                  recoveryGeneration)),
        };
      },
    }),
    [],
  );

  const appSession = sessionRef.current;
  const modRowEpoch = appSession?.eventEpoch;
  const modRowsSupported =
    connection.capabilities?.features.includes('session_mod_rows') ?? false;
  const modRows = useMemo(() => {
    if (
      !modRowsSupported ||
      !appSession ||
      appSession.sessionId !== connection.sessionId
    )
      return undefined;
    return new ModRowAsker(async (row) => {
      if (
        sessionRef.current !== appSession ||
        appSession.eventEpoch !== modRowEpoch
      )
        return { status: 'unanswered' };
      return await appSession.askModRow(row);
    });
  }, [appSession, connection.sessionId, modRowEpoch, modRowsSupported]);
  const hookStatistics = useMemo<HookStatisticsSource | undefined>(() => {
    const session = appSession;
    if (
      !session ||
      !session.workspaceCwd ||
      session.sessionId !== connection.sessionId
    )
      return undefined;
    const workspace =
      connection.sessionContext?.kind === 'workspace'
        ? connection.sessionContext.cwd
        : undefined;
    return {
      sessionId: session.sessionId,
      navigation: turnNavigationStore,
      async readPage(promptId, options) {
        if (sessionRef.current !== session)
          throw new Error('Hook session changed');
        const client = workspace
          ? session.client.workspaceByCwd(workspace)
          : session.client;
        const page = await client.getSessionTurnHooksPage(
          session.sessionId,
          promptId,
          {
            ...options,
            clientId: session.clientId,
          },
        );
        if (sessionRef.current !== session)
          throw new Error('Hook session changed');
        return page;
      },
    };
  }, [
    appSession,
    connection.sessionId,
    connection.sessionContext,
    turnNavigationStore,
  ]);
  const generatedUi = appSession?.session?.generatedUi;
  const generatedUiClientId = appSession?.clientId;
  const generatedUiEventEpoch = appSession?.eventEpoch;
  const generatedUiOwnerSource = useMemo<
    McpAppGeneratedUiOwnerSource | undefined
  >(() => {
    if (
      !appSession ||
      (appSession.restoreStrategy !== undefined &&
        appSession.restoreStrategy.kind !== 'workspace') ||
      !appSession.workspaceCwd ||
      !generatedUiClientId ||
      connection.status !== 'connected' ||
      connection.sessionId !== appSession.sessionId ||
      connection.workspaceCwd !== appSession.workspaceCwd ||
      generatedUiScope.workspaceCwd !== appSession.workspaceCwd
    )
      return undefined;
    const previousScope = generatedUiSessionScopes.current.get(appSession);
    if (previousScope && previousScope !== generatedUiScope.id)
      return undefined;
    generatedUiSessionScopes.current.set(appSession, generatedUiScope.id);
    return {
      scopeId: generatedUiScope.id,
      sessionId: appSession.sessionId,
      clientId: generatedUiClientId,
      workspaceCwd: appSession.workspaceCwd,
      eventEpoch: generatedUiEventEpoch,
      captureOwner() {
        const owner = ownerGuardValue.capture({ includeRecovery: true });
        return {
          isCurrent: () =>
            // owner.isCurrent() already rejects a recovery that started after
            // this capture. Comparing with the generation seen at render as
            // well rejected every attach during a turn: sending a prompt
            // advances the generation without changing the capability receipt.
            // owner.isCurrent() は、この capture の後に始まった回復処理を既に拒否する。描画時に見た
            // 世代番号とも比較すると、ターン中のアタッチがすべて拒否されてしまっていた: プロンプトを送ると
            // 能力の受領（capability receipt）を変えずに世代番号が進むため。
            owner.isCurrent() &&
            !manualSessionClearRef.current &&
            generatedUiScopeRef.current === generatedUiScope &&
            sessionRef.current === appSession &&
            appSession.clientId === generatedUiClientId &&
            appSession.eventEpoch === generatedUiEventEpoch &&
            connectionRef.current.status === 'connected' &&
            connectionRef.current.sessionId === appSession.sessionId &&
            appSession.session.generatedUi === generatedUi &&
            generatedUi?.version === 1 &&
            generatedUi.enabled === true,
        };
      },
    };
  }, [
    appSession,
    connection.sessionId,
    connection.status,
    connection.workspaceCwd,
    generatedUi,
    generatedUiClientId,
    generatedUiEventEpoch,
    generatedUiScope,
    ownerGuardValue,
  ]);
  const generatedUiOwner = useMemo<McpAppGeneratedUiOwner>(
    () => ({
      scopeId: generatedUiScope.id,
      workspaceCwd: generatedUiScope.workspaceCwd,
      source: generatedUiOwnerSource,
      subscribeInvalidation: generatedUiLifecycle.subscribeInvalidation,
      invalidate: generatedUiLifecycle.invalidate,
      captureSessionDeletion: (workspaceCwd) =>
        generatedUiLifecycle.captureSessionDeletion(
          generatedUiScope,
          workspaceCwd,
        ),
    }),
    [generatedUiLifecycle, generatedUiOwnerSource, generatedUiScope],
  );
  useLayoutEffect(() => {
    if (
      appSession &&
      generatedUiOwnerSource &&
      generatedUi?.version === 1 &&
      generatedUi.enabled === false
    ) {
      invalidateGeneratedUi(appSession, 'policy', null);
    }
  }, [appSession, generatedUi, generatedUiOwnerSource, invalidateGeneratedUi]);
  const generatedUiScopeContext = useMemo(
    () => ({ scope: generatedUiScope, lifecycle: generatedUiLifecycle }),
    [generatedUiLifecycle, generatedUiScope],
  );
  const mcpAppGeneratedUi = useMemo(() => {
    if (
      !appSession ||
      !appSession.clientId ||
      connection.status !== 'connected' ||
      appSession.sessionId !== connection.sessionId ||
      !generatedUi
    )
      return undefined;
    return { sessionId: appSession.sessionId, status: generatedUi };
  }, [appSession, connection.sessionId, connection.status, generatedUi]);
  const viewStateSupported =
    knownCapabilities?.features.includes(GENERATED_UI_STATE_FEATURE) === true;
  const mcpAppTools = useMemo(() => {
    const session = appSession;
    if (
      !session ||
      !session.clientId ||
      session.sessionId !== connection.sessionId
    )
      return undefined;
    return {
      sessionId: session.sessionId,
      callTool: (
        request: import('../../mcpAppHostContext.js').McpAppToolCallRequest,
        signal: AbortSignal,
      ) => {
        if (sessionRef.current !== session)
          return Promise.reject(new Error('MCP App session changed'));
        const clientId = session.clientId;
        if (!clientId)
          return Promise.reject(new Error('MCP App client is not attached'));
        return session.client.callMcpAppTool(
          session.sessionId,
          request,
          clientId,
          signal,
        );
      },
      ...(viewStateSupported
        ? {
            viewState: {
              get: (cardId: string) => {
                if (sessionRef.current !== session || !session.clientId)
                  return Promise.reject(new Error('MCP App session changed'));
                return session.client.getGeneratedUiState(
                  session.sessionId,
                  cardId,
                  session.clientId,
                );
              },
              set: (
                cardId: string,
                write: { baseRevision: number; value: unknown },
              ) => {
                if (sessionRef.current !== session || !session.clientId)
                  return Promise.reject(new Error('MCP App session changed'));
                return session.client.setGeneratedUiState(
                  session.sessionId,
                  cardId,
                  write,
                  session.clientId,
                );
              },
            },
          }
        : {}),
    };
  }, [appSession, connection.sessionId, viewStateSupported]);

  // 【補足】すべての Context Provider を入れ子にして children を包む。外側から順に、生成 UI スコープ、
  // MCP App、軌跡（trajectory）、transcript ストア、ターンナビゲーション、接続状態、プロンプト状態、
  // 通知、ワークスペースイベント、アクション、所有者ガード、履歴、プロンプト完了購読、フック統計、
  // Mod 行の各 Context。子コンポーネントは useDaemon* フックで必要なものだけを取り出す。
  return (
    <GeneratedUiScopeContext.Provider value={generatedUiScopeContext}>
      <McpAppGeneratedUiOwnerContext.Provider value={generatedUiOwner}>
        <TrajectoryLiveContext.Provider value={trajectoryLiveStore}>
          <McpAppGeneratedUiContext.Provider value={mcpAppGeneratedUi}>
            <McpAppToolsContext.Provider value={mcpAppTools}>
              <DaemonStoreContext.Provider value={store}>
                <DaemonTurnNavigationContext.Provider
                  value={turnNavigationStore}
                >
                  <DaemonConnectionContext.Provider value={connection}>
                    <DaemonPromptStatusContext.Provider value={promptStatus}>
                      <DaemonSessionNoticesContext.Provider
                        value={noticesValue}
                      >
                        <DaemonWorkspaceEventSignalsContext.Provider
                          value={workspaceEventSignals}
                        >
                          <DaemonActionsContext.Provider value={actions}>
                            <DaemonSessionOwnerGuardContext.Provider
                              value={ownerGuardValue}
                            >
                              <DaemonTranscriptHistoryContext.Provider
                                value={transcriptHistoryValue}
                              >
                                <DaemonPromptSettlementContext.Provider
                                  value={subscribeToPromptSettlement}
                                >
                                  <HookStatisticsContext.Provider
                                    value={hookStatistics}
                                  >
                                    <ModRowAskerContext.Provider
                                      value={modRows}
                                    >
                                      {children}
                                    </ModRowAskerContext.Provider>
                                  </HookStatisticsContext.Provider>
                                </DaemonPromptSettlementContext.Provider>
                              </DaemonTranscriptHistoryContext.Provider>
                            </DaemonSessionOwnerGuardContext.Provider>
                          </DaemonActionsContext.Provider>
                        </DaemonWorkspaceEventSignalsContext.Provider>
                      </DaemonSessionNoticesContext.Provider>
                    </DaemonPromptStatusContext.Provider>
                  </DaemonConnectionContext.Provider>
                </DaemonTurnNavigationContext.Provider>
              </DaemonStoreContext.Provider>
            </McpAppToolsContext.Provider>
          </McpAppGeneratedUiContext.Provider>
        </TrajectoryLiveContext.Provider>
      </McpAppGeneratedUiOwnerContext.Provider>
    </GeneratedUiScopeContext.Provider>
  );
}

// 【補足】turn_complete / turn_error イベントから、購読者へ通知するプロンプト完了イベント
// （DaemonPromptSettledEvent）を作る。stopReason から outcome（completed/cancelled/failed）を決める。
// promptId が無いイベントや他の種類のイベントでは undefined を返す。
function promptSettledFromTurnEvent(
  sessionId: string,
  event: DaemonEvent,
): DaemonPromptSettledEvent | undefined {
  if (event.type !== 'turn_complete' && event.type !== 'turn_error') {
    return undefined;
  }
  const promptId = eventPromptId(event);
  if (!promptId) return undefined;
  const originator = event.originatorClientId
    ? { originatorClientId: event.originatorClientId }
    : {};
  if (event.type === 'turn_error') {
    const data = isRecord(event.data) ? event.data : {};
    return {
      sessionId,
      promptId,
      ...originator,
      outcome: 'failed',
      error: {
        // Same defaults `matchTurnEvent` applies when it turns this frame into
        // the submitter's `DaemonHttpError`, so the rejected promise and the
        // published settlement report one failure identically. A codeless
        // `turn_error` is the common shape — the bridge omits `code` whenever
        // `extractErrorCode` finds none.
        // `matchTurnEvent` がこのフレームを送信者向けの `DaemonHttpError` に変換するときと同じ既定値を使い、
        // reject された Promise と発行される完了通知が同じ失敗を同じように報告するようにする。
        // code の無い `turn_error` はよくある形 — ブリッジは `extractErrorCode` が何も見つけられないと
        // `code` を省略する。
        message: getString(data, 'message') ?? 'Prompt failed',
        code: getString(data, 'code') ?? 'turn_error',
      },
    };
  }
  const stopReason =
    (event.data as DaemonTurnCompleteData | undefined)?.stopReason ??
    'end_turn';
  return {
    sessionId,
    promptId,
    ...originator,
    outcome:
      stopReason === 'cancelled'
        ? 'cancelled'
        : stopReason === 'error'
          ? 'failed'
          : 'completed',
    stopReason,
  };
}

/**
 * Settle the session's active prompt from a `turn_complete` / `turn_error`
 * event. Dispatches `assistant.done` directly on `store`, so callers that have
 * buffered (batched) transcript events must flush them first
 * (`flushTranscriptSync()`) — otherwise `assistant.done` is applied ahead of
 * the turn's still-buffered transcript content.
 *
 * 日本語
 * `turn_complete` / `turn_error` イベントから、セッションの実行中プロンプトを完了させる。
 * `store` に直接 `assistant.done` を dispatch するので、transcript イベントをバッファ（バッチ化）して
 * いる呼び出し側は先にそれをフラッシュ（`flushTranscriptSync()`）しなければならない — そうしないと、
 * まだバッファ中のターンの transcript 内容より先に `assistant.done` が適用されてしまう。
 * 【補足】戻り値は「このイベントでローカルのプロンプトを完了させたか」。promptId が一致する
 * ActivePrompt があれば、その resolve/reject（actions.ts の sendPrompt が待つ Promise）を呼ぶ。
 */
function settleActivePromptFromTurnEvent(
  activePrompts: Map<string, ActivePrompt>,
  settledPrompts: Map<string, SettledPrompt>,
  sessionId: string,
  event: DaemonEvent,
  store: DaemonTranscriptStore,
  setPromptStatus: Dispatch<SetStateAction<DaemonPromptStatus>>,
  passiveAssistantDoneTimerRef: TimerRef,
  opts: {
    requireBoundPromptId?: boolean;
    transcriptAlreadyApplied?: boolean;
  } = {},
): boolean {
  if (event.type !== 'turn_complete' && event.type !== 'turn_error') {
    return false;
  }
  const promptId = (event.data as { promptId?: string } | null | undefined)
    ?.promptId;
  if (!promptId) return false;
  const active = activePrompts.get(sessionId);
  if (!active) return false;
  if (
    active.promptId === undefined &&
    (opts.requireBoundPromptId || active.replayedTurnEvents)
  ) {
    // Keep continuation terminals until the ACK identifies their owner; a
    // later queued turn can finish before that ACK too.
    // 継続（continuation）の終端イベントは、ACK（受付応答）で所有者が判明するまで保持しておく。
    // キューに積まれた後続のターンが、その ACK より先に終わることもある。
    // 【補足】保持したイベントは settleAdmittedPrompt（Provider 内）で promptId 判明後に処理される。
    active.replayedTurnEvents?.set(promptId, event);
    if (!opts.requireBoundPromptId) {
      store.dispatch(
        assistantDoneFromTurnEvent(
          event,
          event.type === 'turn_error'
            ? 'error'
            : ((event.data as DaemonTurnCompleteData | undefined)?.stopReason ??
                'end_turn'),
        ),
      );
    }
    return false;
  }
  if (active.promptId !== undefined && active.promptId !== promptId) {
    return false;
  }

  if (!opts.transcriptAlreadyApplied) {
    clearPassiveAssistantDoneTimer(passiveAssistantDoneTimerRef);
  }
  try {
    const result = matchTurnEvent(event, promptId);
    if (!result) return false;
    if (!opts.transcriptAlreadyApplied) {
      store.dispatch(assistantDoneFromTurnEvent(event, result.stopReason));
      setPromptStatus('idle');
    }
    if (active.resolve) {
      activePrompts.delete(sessionId);
      active.resolve(result);
    } else {
      activePrompts.delete(sessionId);
      settledPrompts.set(getPromptSettledKey(sessionId, promptId), {
        status: 'resolved',
        result,
      });
    }
  } catch (error) {
    if (!opts.transcriptAlreadyApplied) {
      store.dispatch(assistantDoneFromTurnEvent(event, 'error'));
      setPromptStatus('idle');
    }
    if (active.reject) {
      activePrompts.delete(sessionId);
      active.reject(error);
    } else {
      activePrompts.delete(sessionId);
      settledPrompts.set(getPromptSettledKey(sessionId, promptId), {
        status: 'rejected',
        error,
      });
    }
  }
  return true;
}

function isPromptLifecycleTurnEvent(event: DaemonEvent): boolean {
  return event.type === 'turn_complete';
}

// 【補足】生のデーモンイベント（DaemonEvent）を transcript 用の UI イベント（DaemonUiEvent）列へ
// 正規化する共通入口。SDK の normalizeDaemonEvent を呼び、必要なら接続状態（モデル・モード等）も
// 更新する（updateConnectionFromDaemonEvent）。turn_complete は assistant.done を呼び出し側で別途
// 付けるため、ここではキャンセル表示だけを残す。Goal の状態イベントがあれば末尾に追加する。
function normalizeAndFilterEvent(
  event: DaemonEvent,
  clientId: string | undefined,
  opts: { suppressOwnUserEcho: boolean; includeRawEvent: boolean },
  setConnection: Dispatch<SetStateAction<DaemonConnectionState>>,
  behavior: { updateConnection?: boolean; suppressLog?: boolean } = {},
): DaemonUiEvent[] {
  if (!behavior.suppressLog) {
    logSettingsReloadEvent(event);
  }
  if (behavior.updateConnection !== false) {
    updateConnectionFromDaemonEvent(event, setConnection);
  }
  const normalized = normalizeDaemonEvent(event, {
    clientId,
    suppressOwnUserEcho: opts.suppressOwnUserEcho,
    includeRawEvent: opts.includeRawEvent,
  });
  const goalStatusEvent = normalizeGoalStatusEvent(event);
  if (isPromptLifecycleTurnEvent(event)) {
    const cancellation = normalized.filter(
      (item) => item.type === 'prompt.cancelled',
    );
    return goalStatusEvent ? [...cancellation, goalStatusEvent] : cancellation;
  }
  return goalStatusEvent ? [...normalized, goalStatusEvent] : normalized;
}

// 【補足】settings_reloaded（設定ファイルの再読込）イベントをデバッグログに出す。値そのものは出さず、
// 変更されたキー名や再読込されたセッションなどの概要だけを抽出する（秘密情報を漏らさないため【推測】）。
function logSettingsReloadEvent(event: DaemonEvent): void {
  if (event.type !== 'settings_reloaded') return;
  console.debug(
    '[DaemonSessionProvider] settings reloaded:',
    getSettingsReloadLogData(event),
  );
}

function getSettingsReloadLogData(event: DaemonEvent): Record<string, unknown> {
  const log: Record<string, unknown> = {};
  if (event.id !== undefined) log['eventId'] = event.id;
  if (!isRecord(event.data)) {
    log['payload'] = 'non-object';
    return log;
  }

  const env = getSettingsReloadEnvLog(event.data['env']);
  const changedKeys = getStringArray(event.data['changedKeys']);
  const sessionsRefreshed = getStringArray(event.data['sessionsRefreshed']);
  const sessionsSkipped = getStringArray(event.data['sessionsSkipped']);
  const childReloaded = event.data['childReloaded'];
  const childError = getString(event.data, 'childError');

  if (env) log['env'] = env;
  if (changedKeys) log['changedKeys'] = changedKeys;
  if (typeof childReloaded === 'boolean') log['childReloaded'] = childReloaded;
  if (sessionsRefreshed) log['sessionsRefreshed'] = sessionsRefreshed;
  if (sessionsSkipped) log['sessionsSkipped'] = sessionsSkipped;
  if (childError) log['childError'] = childError;
  return log;
}

function getSettingsReloadEnvLog(
  value: unknown,
): { updatedKeys: string[]; removedKeys: string[] } | undefined {
  if (!isRecord(value)) return undefined;
  return {
    updatedKeys: getStringArray(value['updatedKeys']) ?? [],
    removedKeys: getStringArray(value['removedKeys']) ?? [],
  };
}

function getStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((item): item is string => typeof item === 'string');
}

// 【補足】UI イベントのうち、transcript に載せるものと通知（notice）に回すものを振り分ける。
// 'error' イベントは turn_error 由来ならターン内のエラーとして transcript に残し、それ以外は
// daemonErrorEventToNotice で通知に変換する（transcript には載せない）。
// suppressSideEffects=true（ナビゲーション/修復時の再処理）では通知を出さない。
function filterDaemonUiEventsForTranscript(
  sourceEvent: DaemonEvent,
  events: DaemonUiEvent[],
  addNotice: AddDaemonSessionNotice,
  dismissNotice: (id: string) => void,
  behavior: {
    hideHistoryTruncation?: boolean;
    suppressSideEffects?: boolean;
  } = {},
): DaemonUiEvent[] {
  if (behavior.hideHistoryTruncation && isHistoricalReplayMarker(sourceEvent)) {
    return [];
  }
  if (
    !behavior.suppressSideEffects &&
    sourceEvent.type === 'session_snapshot' &&
    isRecord(sourceEvent.data) &&
    sourceEvent.data['recordingDegraded'] === false
  ) {
    const sessionId = getString(sourceEvent.data, 'sessionId');
    if (sessionId) {
      dismissNotice(`daemon.session_recording_degraded:${sessionId}`);
    }
  }
  const filtered: DaemonUiEvent[] = [];
  for (const event of events) {
    if (event.type !== 'error') {
      filtered.push(event);
      continue;
    }
    if (sourceEvent.type === 'turn_error') {
      filtered.push(event);
      continue;
    }
    if (behavior.suppressSideEffects) continue;
    const notice = addNotice(
      daemonErrorEventToNotice(sourceEvent, event as DaemonUiErrorEvent),
    );
    if (notice.category === 'protocol' || notice.category === 'connection') {
      console.warn('[DaemonSessionProvider] daemon notice:', notice);
    }
  }
  return filtered;
}

type DaemonUiErrorEvent = Extract<DaemonUiEvent, { type: 'error' }>;

// 【補足】エラーの発生源イベントの種類ごとに、通知の重大度（severity）・分類（category）・
// 操作（operation）・コードを決める。switch の各 case は Java の switch とほぼ同じ。
function daemonErrorEventToNotice(
  sourceEvent: DaemonEvent,
  event: DaemonUiErrorEvent,
): SessionNoticeInput {
  const base = {
    message: event.text,
    debugMessage: event.text,
    recoverable: event.recoverable,
  };

  switch (sourceEvent.type) {
    case 'session_recording_degraded':
    case 'session_snapshot': {
      const sessionId = isRecord(sourceEvent.data)
        ? getString(sourceEvent.data, 'sessionId')
        : undefined;
      return {
        ...base,
        ...(sessionId
          ? { id: `daemon.session_recording_degraded:${sessionId}` }
          : {}),
        severity: 'warning',
        category: 'system',
        operation: 'record_session',
        code: 'daemon.session_recording_degraded',
      };
    }
    case 'model_switch_failed':
      return {
        ...base,
        severity: 'error',
        category: 'user_action',
        operation: 'switch_model',
        code: 'daemon.switch_model.failed',
      };
    case 'session_died':
      return {
        ...base,
        severity: 'error',
        category: 'connection',
        operation: 'stream',
        code: event.errorKind ?? 'daemon.session_died',
      };
    case 'client_evicted':
      return {
        ...base,
        severity: 'warning',
        category: 'connection',
        operation: 'stream',
        code: 'daemon.client_evicted',
      };
    case 'stream_error':
      return {
        ...base,
        severity: 'warning',
        category: 'connection',
        operation: 'stream',
        code: event.errorKind ?? 'daemon.stream_error',
      };
    default:
      return {
        ...base,
        severity: 'warning',
        category: 'protocol',
        operation: 'normalize_event',
        code: event.code ?? 'daemon.protocol.error',
      };
  }
}

// 【補足】以下は子コンポーネント向けの公開フック群。基本は useContext で Context の値を取り出し、
// Provider の外で呼ばれたら例外を投げる。useOptional* 版は Provider 外では undefined を返す。
// useSyncExternalStore は、React の外にあるストア（transcript ストア等）の変化を購読して
// 再レンダリングさせるための React 標準フック。
export function useDaemonSession(): DaemonSessionContextValue {
  return {
    store: useDaemonTranscriptStore(),
    connection: useDaemonConnection(),
    promptStatus: useDaemonPromptStatus(),
    actions: useDaemonActions(),
  };
}

export function useDaemonTranscriptStore(): DaemonTranscriptStore {
  const store = useContext(DaemonStoreContext);
  if (!store) {
    throw new Error(
      'useDaemonTranscriptStore must be used within DaemonSessionProvider',
    );
  }
  return store;
}

export function useDaemonTranscriptHistory(): DaemonTranscriptHistory {
  const history = useContext(DaemonTranscriptHistoryContext);
  if (!history) {
    throw new Error(
      'useDaemonTranscriptHistory must be used within DaemonSessionProvider',
    );
  }
  return history;
}

export function useDaemonTurnNavigationStore(): DaemonTurnNavigationStore {
  return useDaemonHistoryNavigationStore();
}

export function useDaemonHistoryNavigationStore(): DaemonHistoryNavigationStore {
  const store = useContext(DaemonTurnNavigationContext);
  if (!store) {
    throw new Error(
      'useDaemonTurnNavigationStore must be used within DaemonSessionProvider',
    );
  }
  return store;
}

export function useOptionalDaemonHistoryNavigationStore():
  | DaemonHistoryNavigationStore
  | undefined {
  return useContext(DaemonTurnNavigationContext);
}

export function useDaemonTurnNavigationState(): DaemonTurnNavigationSnapshot {
  const store = useDaemonTurnNavigationStore();
  return useSyncExternalStore(
    store.subscribe,
    store.getSnapshot,
    store.getSnapshot,
  );
}

export function useDaemonTranscriptState(): DaemonTranscriptState {
  const store = useDaemonTranscriptStore();
  return useSyncExternalStore(
    store.subscribe,
    store.getSnapshot,
    store.getSnapshot,
  );
}

export function useDaemonTranscriptBlocks(): readonly DaemonTranscriptBlock[] {
  const store = useDaemonTranscriptStore();
  const getBlocks = useCallback(() => store.getSnapshot().blocks, [store]);
  return useSyncExternalStore(store.subscribe, getBlocks, getBlocks);
}

export function useDaemonPendingPermissions() {
  // wenshao R5 (qwen3.7-max): subscribe at the blocks level instead of
  // the full transcript state. `selectPendingPermissionBlocks` reads
  // only `state.blocks`; subscribing to the full state caused this
  // hook to re-render on every daemon event (text deltas, tool
  // updates, sidechannel changes) even when blocks were unchanged.
  // wenshao R5 (qwen3.7-max): transcript 状態全体ではなく blocks 単位で購読する。
  // `selectPendingPermissionBlocks` は `state.blocks` しか読まないが、状態全体を購読すると、
  // blocks が変わっていなくてもデーモンイベントのたび（テキスト差分、ツール更新、サイドチャネルの
  // 変化）にこのフックが再レンダリングされていた。
  // 【注意: 実装との差異】コメントは `selectPendingPermissionBlocks` と書いているが、実際に呼んでいるのは
  // selectors.ts の selectDaemonPendingPermissions。
  const blocks = useDaemonTranscriptBlocks();
  return useMemo(() => selectDaemonPendingPermissions(blocks), [blocks]);
}

export function useDaemonActiveTodoList() {
  const blocks = useDaemonTranscriptBlocks();
  return useMemo(() => selectDaemonActiveTodoList(blocks), [blocks]);
}

export function useDaemonStreamingState() {
  const store = useDaemonTranscriptStore();
  const promptStatus = useDaemonPromptStatus();
  const getStreamingState = useCallback(
    () => selectDaemonStreamingState(store.getSnapshot().blocks, promptStatus),
    [promptStatus, store],
  );
  return useSyncExternalStore(
    store.subscribe,
    getStreamingState,
    getStreamingState,
  );
}

export function useDaemonActions(): DaemonSessionActions {
  const actions = useContext(DaemonActionsContext);
  if (!actions) {
    throw new Error(
      'useDaemonActions must be used within DaemonSessionProvider',
    );
  }
  return actions;
}

export function useOptionalDaemonActions(): DaemonSessionActions | undefined {
  return useContext(DaemonActionsContext);
}

export function useDaemonSessionOwnerGuard(): DaemonSessionOwnerGuard {
  const guard = useContext(DaemonSessionOwnerGuardContext);
  if (!guard) {
    throw new Error(
      'useDaemonSessionOwnerGuard must be used within DaemonSessionProvider',
    );
  }
  return guard;
}

export function useDaemonWorkspaceEventSignals():
  | DaemonWorkspaceEventSignals
  | undefined {
  return useContext(DaemonWorkspaceEventSignalsContext);
}

export function useDaemonPromptStatus(): DaemonPromptStatus {
  const promptStatus = useContext(DaemonPromptStatusContext);
  if (!promptStatus) {
    throw new Error(
      'useDaemonPromptStatus must be used within DaemonSessionProvider',
    );
  }
  return promptStatus;
}

// 【補足】プロンプト完了通知の購読を管理する内部フック。listener を ref に入れておくことで、
// 呼び出し側が毎回新しい関数を渡しても購読をやり直さずに最新の listener を呼べる。
// subscribe が返す解除関数を useEffect のクリーンアップとしてそのまま返している。
function useDaemonPromptSettledSubscription(
  listener: DaemonPromptSettledListener | undefined,
): DaemonPromptSettlementSubscribe | undefined {
  const subscribe = useContext(DaemonPromptSettlementContext);
  const listenerRef = useRef(listener);
  listenerRef.current = listener;
  useEffect(
    () => subscribe?.((event) => listenerRef.current?.(event)),
    [subscribe],
  );
  return subscribe;
}

export function useDaemonPromptSettled(
  listener: DaemonPromptSettledListener | undefined,
): void {
  const subscribe = useDaemonPromptSettledSubscription(listener);
  if (listener !== undefined && !subscribe) {
    throw new Error(
      'useDaemonPromptSettled must be used within DaemonSessionProvider',
    );
  }
}

export function useOptionalDaemonPromptSettled(
  listener: DaemonPromptSettledListener | undefined,
): void {
  useDaemonPromptSettledSubscription(listener);
}

export function useDaemonConnection(): DaemonConnectionState {
  const connection = useContext(DaemonConnectionContext);
  if (!connection) {
    throw new Error(
      'useDaemonConnection must be used within DaemonSessionProvider',
    );
  }
  return connection;
}

export function useDaemonSessionNotices(): {
  notices: readonly DaemonSessionNotice[];
  dismissNotice(id: string): void;
  clearNotices(): void;
} {
  const value = useContext(DaemonSessionNoticesContext);
  if (!value) {
    throw new Error(
      'useDaemonSessionNotices must be used within DaemonSessionProvider',
    );
  }
  return value;
}

/**
 * The message a person sent to another session with `/send`, as recorded in
 * this one. It is not a turn of this session.
 *
 * 日本語
 * ユーザーが `/send` で別のセッションへ送ったメッセージが、このセッションに記録されたもの。
 * このセッションのターンではない。
 */
function isSentMessageEvent(event: DaemonUiEvent): boolean {
  if (event.type !== 'user.text.delta') return false;
  return (
    parseQwenAgentMessageMeta(event.meta?.[QWEN_AGENT_MESSAGE_META_KEY])
      ?.sentTo !== undefined
  );
}

// 【補足】「モデルが生成中」を示すイベント（アシスタント本文/思考の差分、ツール更新）が含まれるか。
// MCP App 由来のツール呼び出し（toolCallId が 'mcp-app-' で始まる）は UI 操作なので除外する。
function hasActiveGenerationSignal(
  events: ReadonlyArray<DaemonUiEvent>,
): boolean {
  return events.some(
    (event) =>
      event.type === 'assistant.text.delta' ||
      event.type === 'thought.text.delta' ||
      (event.type === 'tool.update' &&
        !event.toolCallId.startsWith('mcp-app-')),
  );
}

// 【補足】agent_message_chunk の _meta.goalStatus（Goal 機能の状態変化）を、transcript に表示する
// 'status'（source: 'goal'）の UI イベントに変換する。対象外なら null。
function normalizeGoalStatusEvent(event: DaemonEvent): DaemonUiEvent | null {
  if (event.type !== 'session_update') return null;
  const data = isRecord(event.data) ? event.data : undefined;
  const update = isRecord(data?.['update'])
    ? data['update']
    : isRecord(event.data)
      ? event.data
      : undefined;
  if (!update || update['sessionUpdate'] !== 'agent_message_chunk') {
    return null;
  }
  const meta = update['_meta'];
  if (!isRecord(meta)) return null;
  const status = normalizeGoalStatus(meta['goalStatus']);
  if (status) {
    return createGoalStatusUiEvent(
      event,
      restoreCanonicalGoalStatusKind(status, meta['goalState']),
    );
  }

  // Per-iteration "checking" events are deliberately not turned into
  // transcript cards: one card per stop-hook turn floods the transcript, and
  // the active goal state is already visible in the status bar. Which kinds do
  // become cards is decided by `normalizeGoalStatus` below, not here -- it
  // admits `paused`, `cleared` and `usage_limited` as well as the terminal
  // kinds, and dropping any of them regresses the bug recorded beside its
  // `paused` entry. This return is only the fallthrough for an event that
  // carried no card.
  // 反復ごとの "checking" イベントは意図的に transcript のカードにしない: stop-hook のターンごとに
  // 1 枚ずつカードを出すと transcript があふれるし、アクティブな goal の状態はステータスバーで既に
  // 見えている。どの種類がカードになるかを決めるのはここではなく下の `normalizeGoalStatus` で —
  // 終端の種類に加えて `paused`, `cleared`, `usage_limited` も受け入れており、どれかを落とすと
  // `paused` の項目の横に記録されたバグが再発する。この return は、カードを持たないイベントの
  // フォールスルー（素通り）にすぎない。
  return null;
}

function createGoalStatusUiEvent(
  event: DaemonEvent,
  status: Record<string, unknown>,
): DaemonUiEvent {
  return {
    type: 'status',
    ...(event.id !== undefined ? { eventId: event.id } : {}),
    ...(event.originatorClientId
      ? { originatorClientId: event.originatorClientId }
      : {}),
    text: '',
    source: 'goal',
    data: status,
  };
}

function restoreCanonicalGoalStatusKind(
  status: Record<string, unknown>,
  goalState: unknown,
): Record<string, unknown> {
  // V2 updates pair a legacy card with canonical state. Keep the legacy wire
  // value stable for older clients while restoring its precise Web Shell label.
  // V2 の更新は旧形式のカードと正規の状態を対にして送る。旧クライアント向けにワイヤー上の旧値
  // （'aborted'）は変えずに保ちつつ、Web Shell では正確なラベル（blocked / usage_limited）に戻す。
  if (status['kind'] !== 'aborted' || !isRecord(goalState)) return status;
  const goal = goalState['goal'];
  if (!isRecord(goal)) return status;
  const canonicalStatus = goal['status'];
  if (canonicalStatus !== 'blocked' && canonicalStatus !== 'usage_limited') {
    return status;
  }
  return { ...status, kind: canonicalStatus };
}

function normalizeGoalStatus(value: unknown): Record<string, unknown> | null {
  if (!isRecord(value)) return null;
  const kind = getString(value, 'kind');
  if (
    kind !== 'set' &&
    kind !== 'cleared' &&
    kind !== 'achieved' &&
    kind !== 'failed' &&
    kind !== 'aborted' &&
    kind !== 'usage_limited' &&
    // Rejecting 'paused' made every surface keep showing a paused goal as
    // actively running: the card never rendered and the active-goal
    // derivation fell back to the previous 'set' card.
    // 'paused' を拒否していたせいで、どの画面でも一時停止中の goal が実行中として表示され続けた:
    // カードが描画されず、アクティブ goal の導出が直前の 'set' カードにフォールバックしたため。
    kind !== 'paused'
  ) {
    return null;
  }
  const condition = getString(value, 'condition');
  if (!condition) return null;
  const iterations = getNumber(value, 'iterations');
  const durationMs = getNumber(value, 'durationMs');
  const setAt = getNumber(value, 'setAt');
  const lastReason = getString(value, 'lastReason');
  return {
    kind,
    condition,
    ...(iterations !== undefined ? { iterations } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(setAt !== undefined ? { setAt } : {}),
    ...(lastReason ? { lastReason } : {}),
  };
}

function getString(
  value: Record<string, unknown>,
  key: string,
): string | undefined {
  const raw = value[key];
  return typeof raw === 'string' ? raw : undefined;
}

function getNumber(
  value: Record<string, unknown>,
  key: string,
): number | undefined {
  const raw = value[key];
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : undefined;
}

// 【補足】受信した UI イベントのうち、ワークスペース/セッションの付随情報（メモリ、エージェント、
// ツール、設定、スキル、MCP、拡張機能、成果物、ソース、初期化、認証、サブセッションタスク）の変化を
// 種類ごとに数え、DaemonWorkspaceEventSignals の各 *Version カウンターを増やす。
// UI 側（useDaemonWorkspaceEventSignals の利用者）はバージョン番号の変化を見て一覧を再取得する。
// 何も変化が無ければ setSignals を呼ばず、無駄な再レンダリングを避ける。
function bumpSessionEventSignals(
  events: readonly DaemonUiEvent[],
  setSignals: Dispatch<SetStateAction<DaemonWorkspaceEventSignals>>,
  workspaceCwd?: string,
  includeArtifactEvents = true,
): void {
  let memory = 0;
  let agents = 0;
  let tools = 0;
  let settings = 0;
  const skillMutations: Array<
    NonNullable<DaemonWorkspaceEventSignals['lastSkillMutation']>
  > = [];
  const seenSkillMutationIds = new Set<string>();
  let mcp = 0;
  let extensions = 0;
  let artifacts = 0;
  let sources = 0;
  let lastExtensionChange:
    | DaemonWorkspaceEventSignals['lastExtensionChange']
    | undefined;
  let init = 0;
  let auth = 0;
  const subSessionTasks = new Map<string, number>();

  for (const event of events) {
    if (event.type === 'session.sub_session_task.changed') {
      subSessionTasks.set(
        event.sessionId,
        (subSessionTasks.get(event.sessionId) ?? 0) + 1,
      );
      continue;
    }
    if (event.type === 'session.source.changed') {
      if (includeArtifactEvents) sources += 1;
      continue;
    }
    if (event.type === 'session.artifact.changed') {
      if (includeArtifactEvents) artifacts += 1;
      continue;
    }
    if (!workspaceCwd) continue;
    switch (event.type) {
      case 'workspace.memory.changed':
        memory += 1;
        break;
      case 'workspace.agent.changed':
        agents += 1;
        break;
      case 'workspace.tool.toggled':
        tools += 1;
        break;
      case 'workspace.settings.changed':
        if (event.mutation?.kind === 'skill_toggle') {
          if (!seenSkillMutationIds.has(event.mutation.id)) {
            seenSkillMutationIds.add(event.mutation.id);
            skillMutations.push(event.mutation);
          }
        } else {
          settings += 1;
        }
        break;
      case 'workspace.mcp.budget_warning':
      case 'workspace.mcp.child_refused':
      case 'workspace.mcp.server_restarted':
      case 'workspace.mcp.server_restart_refused':
      case 'workspace.mcp.server_changed':
        mcp += 1;
        break;
      case 'workspace.extensions.changed':
        extensions += 1;
        lastExtensionChange = {
          ...(event.status ? { status: event.status } : {}),
          ...(event.source ? { source: event.source } : {}),
          ...(event.name ? { name: event.name } : {}),
          ...(event.version ? { version: event.version } : {}),
          ...(event.error ? { error: event.error } : {}),
          refreshed: event.refreshed,
          failed: event.failed,
        };
        break;
      case 'workspace.initialized':
        init += 1;
        break;
      case 'auth.device_flow.started':
      case 'auth.device_flow.throttled':
      case 'auth.device_flow.authorized':
      case 'auth.device_flow.failed':
      case 'auth.device_flow.cancelled':
        auth += 1;
        break;
      default:
        break;
    }
  }

  if (
    memory +
      agents +
      tools +
      settings +
      mcp +
      extensions +
      artifacts +
      sources +
      init +
      auth ===
      0 &&
    skillMutations.length === 0 &&
    subSessionTasks.size === 0
  )
    return;

  setSignals((current) => {
    const existing = workspaceCwd
      ? (current.skillMutationsByCwd?.[workspaceCwd] ?? [])
      : [];
    const existingIds = new Set(existing.map((mutation) => mutation.id));
    const newSkillMutations = skillMutations.filter(
      (mutation) => !existingIds.has(mutation.id),
    );
    if (
      memory +
        agents +
        tools +
        settings +
        mcp +
        extensions +
        artifacts +
        sources +
        init +
        auth ===
        0 &&
      newSkillMutations.length === 0 &&
      subSessionTasks.size === 0
    ) {
      return current;
    }
    const subSessionTaskVersions = { ...current.subSessionTaskVersions };
    for (const [sessionId, count] of subSessionTasks) {
      subSessionTaskVersions[sessionId] =
        (subSessionTaskVersions[sessionId] ?? 0) + count;
    }
    return {
      memoryVersion: current.memoryVersion + memory,
      agentsVersion: current.agentsVersion + agents,
      toolsVersion: current.toolsVersion + tools,
      settingsVersion: current.settingsVersion + settings,
      skillsVersion: current.skillsVersion + newSkillMutations.length,
      mcpVersion: current.mcpVersion + mcp,
      extensionsVersion: current.extensionsVersion + extensions,
      artifactsVersion: current.artifactsVersion + artifacts,
      sourcesVersion: (current.sourcesVersion ?? 0) + sources,
      ...(newSkillMutations.length > 0
        ? { lastSkillMutation: newSkillMutations.at(-1) }
        : current.lastSkillMutation
          ? { lastSkillMutation: current.lastSkillMutation }
          : {}),
      ...(newSkillMutations.length > 0 && workspaceCwd
        ? {
            skillMutationsByCwd: {
              ...current.skillMutationsByCwd,
              [workspaceCwd]: [...existing, ...newSkillMutations],
            },
          }
        : current.skillMutationsByCwd
          ? { skillMutationsByCwd: current.skillMutationsByCwd }
          : {}),
      ...(lastExtensionChange ? { lastExtensionChange } : {}),
      ...(Object.keys(subSessionTaskVersions).length > 0
        ? { subSessionTaskVersions }
        : {}),
      initVersion: current.initVersion + init,
      authVersion: current.authVersion + auth,
    };
  });
}

// 【補足】以下は HTTP エラーの分類ヘルパー。接続ループの catch 側で、再試行するか・終端とするかの
// 判断に使う。413 はレスポンス本文に retryable: true があるときだけ再試行可能（メモリ逼迫）とみなす。
function isRetryablePayloadTooLargeHttpError(error: unknown): boolean {
  const status = extractHttpStatus(error);
  return (
    status === 413 &&
    error instanceof DaemonHttpError &&
    isRecord(error.body) &&
    error.body['retryable'] === true
  );
}

function isTerminalSessionHttpError(error: unknown): boolean {
  if (isSessionArchivedHttpError(error)) return true;
  if (isRetryablePayloadTooLargeHttpError(error)) return false;
  const status = extractHttpStatus(error);
  return status !== undefined && TERMINAL_SESSION_HTTP_STATUSES.has(status);
}

/**
 * The daemon answers 409 `{ code: 'session_archived' }` for every active-route
 * load/resume/attach of an archived session. A plain 409 (for example a
 * session-writer conflict) stays retriable: that conflict can clear on its own.
 * An archived session will not, so retrying loops forever on an empty
 * transcript — treat the error as terminal and park with a visible error
 * instead of reconnecting.
 *
 * 日本語
 * アーカイブ済みセッションに対するアクティブ系ルートの load/resume/attach には、デーモンは常に
 * 409 `{ code: 'session_archived' }` を返す。単なる 409（例: セッション書き込み権の競合）は
 * 再試行可能のまま: その競合は自然に解消しうる。アーカイブ済みセッションは解消しないので、再試行すると
 * 空の transcript のまま永久にループする — 終端エラーとして扱い、再接続せずにエラーを表示して停止する。
 * 【補足】client/components/SplitView.tsx からも import されている。
 */
export function isSessionArchivedHttpError(error: unknown): boolean {
  if (!(error instanceof DaemonHttpError) || error.status !== 409) return false;
  const body = isRecord(error.body) ? error.body : undefined;
  return body?.['code'] === 'session_archived';
}

function isAuthFailureHttpError(error: unknown): boolean {
  const status = extractHttpStatus(error);
  return status !== undefined && AUTH_FAILURE_HTTP_STATUSES.has(status);
}

// 【補足】「セッションがクローズ処理中」を表す 404 か（クローズ完了後に再試行すればよい）。
// 新しいデーモンは code: 'session_closing' を返し、client_identity 非対応の古いデーモンでは
// エラーメッセージ文字列の末尾で判定する（allowLegacyMessage）。
function isClosingSessionLoadError(
  error: unknown,
  allowLegacyMessage = false,
): boolean {
  if (!(error instanceof DaemonHttpError) || error.status !== 404) return false;
  const body = isRecord(error.body) ? error.body : undefined;
  return (
    body?.['code'] === 'session_closing' ||
    (allowLegacyMessage &&
      typeof body?.['error'] === 'string' &&
      body['error'].endsWith(
        'The session is closing; retry after close completes',
      ))
  );
}

function isRestoreInProgressLoadError(
  error: unknown,
): error is DaemonHttpError {
  if (!(error instanceof DaemonHttpError) || error.status !== 409) return false;
  const body = isRecord(error.body) ? error.body : undefined;
  return body?.['code'] === 'restore_in_progress';
}

// 【補足】409 restore_in_progress（別の復元が進行中）の場合の再試行待ち時間（ミリ秒）を返す。
// retryAfterSeconds があればそれを使い（上限 RESTORE_IN_PROGRESS_RETRY_MAX_MS）、無ければ 5 秒。
// 再試行不可、または放棄された復元の後始末待ち（awaiting_abandoned_cleanup）なら undefined。
// `error is DaemonHttpError` を返す上の isRestoreInProgressLoadError は型ガードで、true の分岐では
// error が DaemonHttpError 型として扱える（Java の instanceof 後のキャストが不要になるイメージ）。
function getRestoreInProgressRetryDelayMs(error: unknown): number | undefined {
  if (!isRestoreInProgressLoadError(error)) return undefined;
  const body = isRecord(error.body) ? error.body : undefined;
  if (
    body?.['retryable'] !== true ||
    body['reason'] === 'awaiting_abandoned_cleanup'
  ) {
    return undefined;
  }
  const retryAfterSeconds = body['retryAfterSeconds'];
  return typeof retryAfterSeconds === 'number' &&
    Number.isFinite(retryAfterSeconds) &&
    retryAfterSeconds > 0
    ? Math.min(
        Math.ceil(retryAfterSeconds * 1000),
        RESTORE_IN_PROGRESS_RETRY_MAX_MS,
      )
    : 5000;
}
