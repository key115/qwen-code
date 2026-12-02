/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { userPromptTimestamp } from './last-user-prompt-time.js';
import { shellResultText } from '../utils/shell-result.js';
import type { SessionSourcesSnapshot } from './session-sources.js';
import type { GeneratedUiStateRecordPayload } from './generated-ui-state.js';
import type { ContentBlock } from '@agentclientprotocol/sdk';

import { type Config } from '../config/config.js';
import type { ToolLifecycleRecord } from '../telemetry/tool-lifecycle.js';
import type { RequestLifecycleRecord } from '../telemetry/request-lifecycle.js';
import type { HookLifecycleRecord } from '../telemetry/hook-lifecycle-contract.js';
import {
  backgroundTurnContext,
  type BackgroundNotificationTurn,
} from '../utils/background-turn-context.js';
import { getCurrentAgentId } from '../agents/runtime/agent-context.js';
import { ApprovalMode } from '../config/approval-mode.js';
import path from 'node:path';
import fs from 'node:fs';
import {
  isManagedExecutionTranscriptSync,
  readManagedExecutionEvidenceSync,
} from '../utils/sessionStorageUtils.js';
import { withoutCompactionTranscriptHint } from './compaction-transcript-hint.js';
import {
  SessionExecutionEngineError,
  type SessionExecutionEngine,
  type SessionExecutionEnginePayload,
} from './session-execution-engine.js';
import { createHash, randomUUID, type Hash } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { isDeepStrictEqual } from 'node:util';
import type {
  PartListUnion,
  Part,
  Content,
  FunctionDeclaration,
  GenerateContentResponseUsageMetadata,
} from '@google/genai';
import { createModelContent, createUserContent } from '../core/genai-compat.js';
import { getToolCallFingerprint } from '../core/toolCallIdUtils.js';
import { canonicalToolName } from '../tools/tool-names.js';
import * as jsonl from '../utils/jsonl-utils.js';
import { getGitBranch } from '../utils/gitUtils.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import {
  observeToolResultBoundary,
  toolResultBoundaryArtifact,
  toolResultPartDiagnosticValues,
} from '../tools/tool-result-boundary-diagnostics.js';
import { compactToolResultDisplayForRecording } from '../utils/toolResultDisplayCompaction.js';
import { stripRuntimeSnapshotPrefix } from '../utils/runtimeModelPrefix.js';
import type { AttributionSnapshot } from './commitAttribution.js';
import { modPromptTitleKey, tryGenerateSessionTitle } from './sessionTitle.js';
import {
  readSessionTitleSidecar,
  sessionTitleSidecarPath,
  truncateTitleForList,
  writeSessionTitleSidecar,
} from './session-title-sidecar.js';
import {
  sessionArtifactSummarySidecarPath,
  writeSessionArtifactSummarySidecar,
} from './session-artifact-summary-sidecar.js';
import {
  addPromptUuidToBloom,
  createPromptUuidBloom,
  decodePromptUuidBloom,
  encodePromptUuidBloom,
  PROMPT_UUID_BLOOM_MAX_BYTES,
  PROMPT_UUID_BLOOM_MAX_ITEMS,
  readSessionPromptTimeSidecarAsync,
  removeSessionPromptTimeSidecar,
  sessionPromptTimeSidecarPath,
  writeSessionPromptTimeSidecar,
  type PromptUuidBloomState,
} from './session-prompt-time-sidecar.js';
import type {
  ChatCompressionInfo,
  ToolCallResponseInfo,
} from '../core/turn.js';
import type { Status } from '../core/coreToolScheduler.js';
import type { AgentResultDisplay, FileDiff } from '../tools/tools.js';
import type { UiEvent } from '../telemetry/uiTelemetry.js';
import type {
  FileHistorySnapshot,
  SerializedFileHistorySnapshot,
} from './fileHistoryService.js';
import { serializeSnapshot } from './fileHistoryService.js';
import type {
  SessionArtifactEventRecordPayload,
  SessionArtifactSnapshotRecordPayload,
} from './session-artifact-persistence.js';
import {
  acquireSessionArchiveWriteLock,
  assertSessionArchiveGeneration,
  readSessionArchiveGeneration,
  withSessionArchiveWriteLockSync,
} from './session-archive-write-fence.js';
import {
  SessionTranscriptChangedError,
  SessionWriterLostError,
  SessionWriterUnavailableError,
  type SessionWriterCommitProof,
  SessionWriterLease,
} from './session-writer-lease.js';
import {
  GENERATED_UI_STATE_SUBTYPE,
  prepareTranscriptRecords,
} from '../utils/transcript-records.js';
import {
  getApiHistoryPromptId,
  isApiHistoryDirectoryContext,
} from '../utils/api-history-metadata.js';
import { getStartupContextLength } from '../core/environmentContext.js';
import { getRecordRewindId } from './session-api-history.js';
import {
  collectSessionTurnState,
  computeInitialTurnFromHistory,
} from './session-turn-state.js';
import {
  deleteTranscriptMessageGroups,
  getTranscriptMessageGroups,
  messageGroupsSnapshot,
  MessageGroupDeletionError,
  parseMessageGroupTranscript,
  telemetryRecordIdentity,
  type DeleteMessageGroupsRequest,
  type DeleteMessageGroupsResult,
  type MessageGroupsSnapshot,
} from '../utils/message-group-deletion.js';
import type {
  AgentMentionRecordPayload,
  AgentMessageRecordPayload,
} from '../agents/session-agents/contract.js';
import type {
  GoalRecord,
  GoalStateRecordPayloadV2,
  GoalTurnPermit,
  TranscriptCursor,
} from '../goals/goal-protocol.js';
import {
  deleteSessionGoalSidecar,
  projectGoalSidecar,
  writeSessionGoalSidecar,
} from './session-goal-sidecar.js';
import {
  collectPendingBranchToolCalls,
  resolveCompletedTurnBranchCandidateFromRecords,
  updatePendingBranchToolCalls,
  type BranchCheckpointRecordPayloadV1,
  type BranchPoint,
  type BranchToolCallIdentity,
} from './branch-points.js';
const debugLogger = createDebugLogger('CHAT_RECORDING');

/**
 * Maximum number of auto-title generation attempts per session. See
 * {@link ChatRecordingService.autoTitleAttempts} for the rationale behind
 * retrying across turns.
 *
 * 日本語
 * セッションごとの自動タイトル生成の最大試行回数です。ターンをまたいで再試行する理由は ChatRecordingService.autoTitleAttempts を参照してください。
 */
const AUTO_TITLE_ATTEMPT_CAP = 3;
const MAX_TITLE_USER_DISPLAY_TEXTS = 20;
const SESSION_FILE_DIFF_AGGREGATE_CHAR_LIMIT = 100_000;
const SESSION_FILE_DIFF_CHAR_LIMIT = 50_000;
const SESSION_FILE_CONTENT_CHAR_LIMIT = 16_000;

/**
 * Re-append tail-readable metadata to EOF once this many bytes of other JSONL
 * content have been written since its last anchor. Half of the reader's 64KB
 * tail window leaves room for the anchor record itself.
 *
 * 日本語
 * メタデータの最後の記録以降に、このバイト数以上の JSONL が書き込まれたら、末尾から読み取れるようメタデータをもう一度末尾に追記します。読み取り側が末尾の 64 KB を参照するため、その半分で追記するとメタデータ自身の大きさの分も収まります。
 */
const METADATA_REANCHOR_BYTES = 32 * 1024;

function isFileDiffDisplay(resultDisplay: unknown): resultDisplay is FileDiff {
  if (
    typeof resultDisplay !== 'object' ||
    resultDisplay === null ||
    !('fileDiff' in resultDisplay) ||
    !('fileName' in resultDisplay) ||
    !('originalContent' in resultDisplay) ||
    !('newContent' in resultDisplay)
  ) {
    return false;
  }

  const display = resultDisplay as Record<string, unknown>;
  const originalContent = display['originalContent'];
  return (
    typeof display['fileDiff'] === 'string' &&
    typeof display['fileName'] === 'string' &&
    typeof display['newContent'] === 'string' &&
    (originalContent === null || typeof originalContent === 'string')
  );
}

function stringLength(value: string | null | undefined): number {
  return typeof value === 'string' ? value.length : 0;
}

function truncateMiddleForSession(value: string, limit: number): string {
  if (value.length <= limit) {
    return value;
  }

  const marker = `\n[... truncated for saved session preview; original length: ${value.length} characters ...]\n`;
  const contentBudget = Math.max(0, limit - marker.length);
  const headLength = Math.ceil(contentBudget * 0.6);
  const tailLength = contentBudget - headLength;

  return (
    value.slice(0, headLength) +
    marker +
    (tailLength > 0 ? value.slice(value.length - tailLength) : '')
  );
}

function buildSyntheticDiffPreview(display: FileDiff): string {
  const originalLength = stringLength(display.originalContent);
  return [
    `--- ${display.fileName}`,
    `+++ ${display.fileName}`,
    '@@ -1 +1 @@',
    `-Full diff omitted from saved session history; original fileDiff length: ${display.fileDiff.length} characters.`,
    `+Saved session preview only; originalContent length: ${originalLength} characters, newContent length: ${display.newContent.length} characters.`,
  ].join('\n');
}

function sanitizeFileDiffForRecording(display: FileDiff): FileDiff {
  const fileDiffLength = display.fileDiff.length;
  const originalContentLength = stringLength(display.originalContent);
  const newContentLength = display.newContent.length;
  const aggregateLength =
    fileDiffLength + originalContentLength + newContentLength;

  const fileDiffTruncated = fileDiffLength > SESSION_FILE_DIFF_CHAR_LIMIT;
  const originalContentTruncated =
    originalContentLength > SESSION_FILE_CONTENT_CHAR_LIMIT;
  const newContentTruncated =
    newContentLength > SESSION_FILE_CONTENT_CHAR_LIMIT;

  if (
    aggregateLength <= SESSION_FILE_DIFF_AGGREGATE_CHAR_LIMIT &&
    !fileDiffTruncated &&
    !originalContentTruncated &&
    !newContentTruncated
  ) {
    return display;
  }

  return {
    ...display,
    fileDiff: fileDiffTruncated
      ? buildSyntheticDiffPreview(display)
      : display.fileDiff,
    originalContent:
      display.originalContent !== null && originalContentTruncated
        ? truncateMiddleForSession(
            display.originalContent,
            SESSION_FILE_CONTENT_CHAR_LIMIT,
          )
        : display.originalContent,
    newContent: newContentTruncated
      ? truncateMiddleForSession(
          display.newContent,
          SESSION_FILE_CONTENT_CHAR_LIMIT,
        )
      : display.newContent,
    truncatedForSession: true,
    fileDiffLength,
    originalContentLength,
    newContentLength,
    fileDiffTruncated,
    originalContentTruncated,
    newContentTruncated,
  };
}

export function sanitizeToolCallResultForRecording<
  T extends Partial<ToolCallResponseInfo>,
>(toolCallResult: T): T {
  const resultDisplay = toolCallResult.resultDisplay;
  if (isFileDiffDisplay(resultDisplay)) {
    const sanitizedResultDisplay = sanitizeFileDiffForRecording(resultDisplay);
    if (sanitizedResultDisplay === resultDisplay) {
      return toolCallResult;
    }

    return {
      ...toolCallResult,
      resultDisplay: sanitizedResultDisplay,
    } as T;
  }

  const sanitizedResultDisplay =
    compactToolResultDisplayForRecording(resultDisplay);
  if (sanitizedResultDisplay === resultDisplay) {
    return toolCallResult;
  }

  return {
    ...toolCallResult,
    resultDisplay: sanitizedResultDisplay,
  } as T;
}

/**
 * Users who don't want the fast model silently generating titles can opt
 * out at runtime: `QWEN_DISABLE_AUTO_TITLE=1` (or any truthy-ish value)
 * makes {@link ChatRecordingService.maybeTriggerAutoTitle} a no-op without
 * touching the rest of the feature (so `/rename --auto` still works on
 * explicit user request). Read per-call rather than cached so tests can
 * flip the var between cases without reloading the module; the cost of
 * one env lookup per assistant turn is irrelevant next to an LLM call.
 *
 * 日本語
 * 高速モデルに自動でタイトルを作らせたくない場合は、実行時に QWEN_DISABLE_AUTO_TITLE=1 または有効とみなす値を設定できます。ChatRecordingService.maybeTriggerAutoTitle が何もせず、ほかの機能には影響しません。ユーザーが明示的に実行する /rename --auto は動きます。テストごとにモジュールを再読み込みせず値を切り替えられるよう、キャッシュせず呼び出しごとに読みます。アシスタントターンごとの環境変数の取得は、LLM 呼び出しと比べて無視できる負荷です。
 */
function autoTitleDisabledByEnv(): boolean {
  const v = process.env['QWEN_DISABLE_AUTO_TITLE'];
  if (!v) return false;
  // Accept "0", "false", "no", "off" (case-insensitive) as "not disabled".
  //
  // 日本語
  // "0"、"false"、"no"、"off" は大文字と小文字を区別せず受け付け、自動生成を有効のままにします。
  const lowered = v.trim().toLowerCase();
  return (
    lowered !== '' &&
    lowered !== '0' &&
    lowered !== 'false' &&
    lowered !== 'no' &&
    lowered !== 'off'
  );
}

/**
 * A single record stored in the JSONL file.
 * Forms a tree structure via uuid/parentUuid for future conversation branching support.
 *
 * Each record is self-contained with full metadata, enabling:
 * - Append-only writes (crash-safe)
 * - Tree reconstruction by following parentUuid chain
 * - Future conversation branching by forking from any historical record
 *
 * 日本語
 * JSONL ファイルの記録一件です。将来の会話の分岐に備え、uuid と parentUuid でツリーを構成します。
 * 各記録がすべてのメタデータを持つので、クラッシュに強い追記専用の書き込みができます。parentUuid の連鎖からツリーを再構築でき、将来は過去の任意の記録から会話を分岐できます。
 */
export type ChatRecordProvenance =
  | 'real_user'
  | 'assistant_output'
  | 'tool_result'
  | 'execution_output'
  | 'goal_control'
  | 'goal_runtime'
  | 'system'
  /** Written on behalf of a workspace agent (session multi-agent). （セッションで協働するワークスペースエージェントに代わり書き込んだ記録です。） */
  | 'external_agent'
  /** A prompt a Mod submitted with `$.prompt.submit`, not the person's. （ユーザー自身ではなく、Mod が $.prompt.submit で送信したプロンプトです。） */
  | 'mod_prompt';

export type RecordToolResultOptions = {
  subtype?: 'code_mode_tool_result' | 'tool_loop_end';
} & (
  | {
      goalContext?: GoalTurnPermit;
      provenance?: 'tool_result';
    }
  | {
      goalContext: GoalTurnPermit;
      provenance: 'goal_runtime' | 'execution_output';
    }
);

// A prompt a Mod submitted keeps its turn's place in the title projection but
// offers the title nothing, since the user did not type it. It is `null`, not
// `''`, so it does not switch the title to the projection on its own.
//
// 日本語
// Mod が送ったプロンプトは、タイトルを決めるために整形した並びの中でターンの位置を保ちます。
// ユーザーが入力した内容ではないため、タイトルの候補は返しません。
// 空文字列の代わりに null とし、それ自体ではタイトルの参照先を整形した値に切り替えません。
function titleText(record: ChatRecord): string | null | undefined {
  if (record.provenance === 'mod_prompt') return null;
  return (record.systemPayload as UserPromptRecordPayload | undefined)
    ?.displayText;
}

/**
 * The label a transcript's first user turn supports, under the same policy
 * the list reader uses to derive that label from an intact transcript: an
 * explicitly empty `displayText` projection offers nothing and lets a later
 * prompt label the session, a record without a projection falls back to its
 * own text parts, and a Mod-submitted prompt is not filtered out (the reader
 * does not filter it either). Both sidecar writers go through this one
 * function so a live write and a resume seed cannot disagree.
 *
 * 日本語
 * 会話記録の最初のユーザーターンから決められる表示名です。正常な会話記録から一覧の読み取り処理が名前を決める規則と同じです。displayText の整形結果が明示的に空なら名前を返さず、その後のプロンプトを候補にします。整形結果そのものがない記録では自身のテキスト要素を使います。一覧の読み取り処理と同じく Mod が送信したプロンプトも対象です。補助ファイルへの書き込みは両方ともこの関数を通し、実行時の書き込みと再開時の初期値が食い違わないようにします。
 */
function firstPromptLabelText(record: ChatRecord): string | undefined {
  const payload = record.systemPayload as UserPromptRecordPayload | undefined;
  if (payload?.displayText !== undefined) {
    return payload.displayText.trim() || undefined;
  }
  return (
    record.message?.parts
      ?.find((part): part is { text: string } => 'text' in part)
      ?.text?.trim() || undefined
  );
}

function copyGoalContext(goalContext: GoalTurnPermit): GoalTurnPermit {
  return {
    goalId: goalContext.goalId,
    revision: goalContext.revision,
    turnId: goalContext.turnId,
  };
}

/** An `agent_mention` / `agent_message` record found by its key. （キーから見つかった agent_mention または agent_message の記録です。） */
export interface ExternalAgentRecordRef {
  uuid: string;
  /** The record's own ISO 8601 timestamp. （記録自身が持つ ISO 8601 のタイムスタンプです。） */
  timestamp: string;
}

/**
 * Where a Managed session's records go instead of the transcript: the record
 * sink of its Managed Session authority. Declared structurally so this module
 * does not depend on the managed runtime.
 *
 * 日本語
 * Managed セッションが会話記録の代わりに書き込む、Managed Session の管理主体の記録先です。このモジュールが管理対象ランタイムに依存しないよう、構造が同じ型として宣言します。
 */
export interface ManagedSessionRecordWriter {
  /**
   * Whether the Managed Session format has a mapping for the record and the
   * record has the shape that mapping takes.
   *
   * 日本語
   * Managed Session の形式に記録の変換規則があり、記録の構造がその規則を満たすかどうかです。
   */
  canCarry(record: ChatRecord): boolean;
  /** Commits the record to the log as a Managed transaction. （記録を Managed のトランザクションとしてログへ確定します。） */
  write(record: ChatRecord): Promise<void>;
  /** The reader-facing records rebuilt from the log, in log order. （ログから順番どおりに再構築した、読み取り側向けの記録です。） */
  project(): Promise<ChatRecord[]>;
  /** Records that this session stopped advancing the log. （このセッションがログを進めなくなったことを記録します。） */
  stopAdvancing(): Promise<void>;
  /** The committed position the writer is sealed with. （書き込みを締め切った時点の、確定済みのログ位置です。） */
  commitProof(): SessionWriterCommitProof;
  /** The log's size in bytes, or `undefined` when it cannot be read. （ログのバイト数です。読み取れない場合は undefined です。） */
  logSize(): number | undefined;
}

/**
 * A record the Managed Session format has no mapping for, or a record in a
 * shape its mapping does not take. It is refused before it is queued, so the
 * session keeps recording.
 *
 * 日本語
 * Managed Session の形式に変換規則がないか、その規則を満たす構造ではない記録です。キューへ入れる前に拒否し、セッションは記録を続けます。
 */
export class ManagedSessionRecordRefusedError extends Error {
  readonly code = 'managed_session_record_refused';

  constructor(record: Pick<ChatRecord, 'type' | 'subtype'>) {
    super(
      `A Managed session cannot record a ${record.type} record` +
        `${record.subtype ? ` with subtype ${record.subtype}` : ''}.`,
    );
    this.name = 'ManagedSessionRecordRefusedError';
  }
}

export interface ChatRecord {
  /** Daemon admission identity, distinct from CLI file-history prompt IDs. （デーモンで受け付けを管理する ID です。CLI がファイル履歴に使うプロンプト ID とは別です。） */
  daemonPromptId?: string;
  /** Unique identifier for this logical message （この論理上のメッセージに固有の ID です。） */
  uuid: string;
  /** UUID of the parent message; null for root (first message in session) （親メッセージの UUID です。ルートに当たるセッションの最初のメッセージでは null です。） */
  parentUuid: string | null;
  /** Session identifier - groups records into a logical conversation （記録を一つの会話にまとめるセッション ID です。） */
  sessionId: string;
  /** ISO 8601 timestamp of when the record was created （記録の作成時刻を示す ISO 8601 のタイムスタンプです。） */
  timestamp: string;
  /**
   * Message type: user input, assistant response, tool result, or system event.
   * System records are append-only events that can alter how history is reconstructed
   * (e.g., chat compression checkpoints) while keeping the original UI history intact.
   *
   * 日本語
   * メッセージの種類です。ユーザー入力、アシスタントの応答、ツール結果、システムイベントが該当します。システム記録は追記専用のイベントで、UI の元の履歴を保持したまま、チャットの圧縮チェックポイントなどで履歴の再構築方法を変更できます。
   */
  type: 'user' | 'assistant' | 'tool_result' | 'system';
  /** Optional subtype for distinguishing non-standard records （標準とは異なる記録を区別する任意の下位種別です。） */
  subtype?:
    | 'chat_compression'
    | 'memory_catalog_snapshot'
    | 'permission_context_snapshot'
    | 'slash_command'
    | 'ui_telemetry'
    | 'at_command'
    | 'attribution_snapshot'
    | 'notification'
    | 'background_task_completed'
    | 'cron'
    | 'mid_turn_user_message'
    | 'custom_title'
    | 'parent_session'
    | 'session_source'
    | 'session_execution_engine'
    | 'omni_recall'
    | 'session_model'
    | 'session_approval_mode'
    | 'session_workflow_mode'
    | 'rewind'
    | 'agent_bootstrap'
    | 'agent_launch_prompt'
    | 'agent_retry'
    | 'agent_session_ready'
    | 'file_history_snapshot'
    | 'user_text_elements'
    | 'session_artifact_event'
    | 'session_artifact_snapshot'
    | 'session_sources_snapshot'
    | 'generated_ui_state'
    | 'branch_checkpoint'
    | 'goal_state'
    | 'goal_runtime'
    | 'goal_turn_end'
    | 'code_mode_tool_result'
    | 'tool_loop_end'
    | 'realtime_message'
    | 'turn_result'
    | 'turn_attempt'
    | 'managed_session_header_v1'
    | 'managed_session_event_v1'
    | 'managed_session_commit_v1'
    // Session multi-agent records (agents/session-agents/contract.ts). Both
    // are `type: 'user'`: kept in model history, but never a real user
    // prompt, a turn boundary, a title source, or a cold notification.
    //
    // 日本語
    // セッションで協働するマルチエージェントの記録です。agents/session-agents/contract.ts を参照してください。
    // どちらも type: 'user' としてモデルの履歴に残しますが、実際のユーザー入力、
    // ターンの境界、タイトルの出所、送信前の通知には該当しません。
    | 'agent_mention'
    | 'agent_message';
  /** Explicit source classification used by Goal evidence validation. （ゴールの根拠の検証に使う、明示的な発生元の分類です。） */
  provenance?: ChatRecordProvenance;
  /** Goal identity and logical turn that owned this model-facing record. （モデルが読むこの記録を所有する、ゴールの識別情報と論理上のターンです。） */
  goalContext?: GoalTurnPermit;
  backgroundTurn?: BackgroundNotificationTurn;
  /**
   * `true` on a `subtype: 'notification'` record that IS the user entry of a
   * turn the `LlmClient.sendMessageStream` send path admitted and went on to
   * send (`client.ts`), so the stamp exists even where the admission branch
   * runs outside `backgroundTurnContext`. Records persisted BEFORE their turn
   * ran (`recordNotificationStrict`, the pre-send `recordNotification` copies)
   * carry no stamp. This is the only reliable separator between the two — both
   * share `provenance: 'system'` + `subtype: 'notification'`, and
   * `backgroundTurn` vanishes on the `channelTask` admission branch
   * (`backgroundTurnContext.exit`). Session recovery trims only unstamped
   * notification records: a stamped-but-unanswered entry is treated as an
   * `interrupted_prompt`, not as a cold notification nobody owes a response.
   *
   * The stamp means "admitted and sent", NOT "the model accepted a request".
   * Every pre-send refusal gate on that path — `MaxSessionTurns`,
   * `!boundedTurns`, the session token limit, the arena control signal —
   * returns after the record is appended, and an abort before the first token
   * does too, so a refused or aborted turn is stamped as well and then
   * recovers as `interrupted_prompt`. That false positive is accepted: the
   * record cannot move below the gates without losing the resumed info item it
   * exists to restore, and an appended JSONL record cannot be mutated
   * afterwards. Only the abort arm needs no setup — the gates are off or
   * unreachable by default (`maxSessionTurns` is `-1`, the arena client is
   * unset, `boundedTurns` reaches 0 only once the turn recursion is
   * exhausted) — and the only observable symptom today is one recovery banner
   * line, because no consumer of a record-derived plan reads `continuation`.
   * Pinned by the cap-refusal case in `client.test.ts`.
   *
   * 日本語
   * subtype: 'notification' のうち、LlmClient.sendMessageStream の送信経路が受け付けて送信処理へ進んだターンの、ユーザー側の項目に true を設定します（client.ts）。受け付けの分岐が backgroundTurnContext の外で動いても記録されます。ターン実行より前に保存する記録（recordNotificationStrict や、送信前に recordNotification が作るコピー）には付きません。両方とも provenance: 'system' と subtype: 'notification' を持ち、channelTask の受け付けが backgroundTurnContext.exit を通ると backgroundTurn がなくなるので、これが両者を確実に区別する唯一の印です。セッションの復旧では印のない通知だけを切り詰め、印があって未応答の項目は応答を必要としない通知ではなく interrupted_prompt として扱います。
   * 印を付けた時点でモデルがリクエストを受理したとは限りません。MaxSessionTurns、!boundedTurns、セッショントークン上限、Arena の制御シグナルによる送信前の拒否や、最初のトークンの前の中止は、記録を追記してから戻るため、拒否または中止したターンも印が付き interrupted_prompt として復旧します。復旧時に戻すべき情報項目が失われるので、記録を判定より後ろへ移せません。追記した JSONL の記録も後から変更できないため、この誤判定を許容します。中止以外の分岐は既定では無効か到達しません。maxSessionTurns は -1、Arena クライアントは未設定で、boundedTurns が 0 になるのはターンの再帰枠を使い切った後です。現時点で表に出るのは復旧バナーの一行だけです。記録から復旧計画を得る側が continuation を読まないためです。client.test.ts の上限による拒否のテストで検証します。
   */
  deliveredTurn?: boolean;
  /**
   * Marks a `subtype: 'notification'` record that is really a Teammate turn
   * (the leader receiving a teammate message). Teammate envelopes record like
   * notifications for UI restoration, but the live Prompts statistic counts
   * them (UserQuery/Cron/Teammate), so the resume seed must count them while
   * excluding cold background notifications (R17-1).
   *
   * 日本語
   * リーダーがチームメンバーのメッセージを受け取る Teammate ターンを表す subtype: 'notification' の印です。チームメンバーのメッセージは UI の復元のため通知と同じように記録しますが、稼働中の Prompts の統計では UserQuery、Cron、Teammate を数えます。再開時の初期値にはこれらを含め、ターンをまだ開始していないバックグラウンド通知を除きます（R17-1）。
   */
  teammateTurn?: boolean;
  /** Working directory at time of message （メッセージの時点の作業ディレクトリです。） */
  cwd: string;
  /** CLI version for compatibility tracking （互換性を追跡するための CLI バージョンです。） */
  version: string;
  /** Current git branch, if available （取得できた場合の現在の Git ブランチです。） */
  gitBranch?: string;
  /** Stable identity shared with the visible user turn and API history. （画面上のユーザーターンと API の履歴で共有する固定の識別情報です。） */
  promptId?: string;

  // Content field - raw API format for history reconstruction
  //
  // 日本語
  // 履歴を再構築するための、API の形式のままの Content フィールドです。

  /**
   * The actual Content object (role + parts) sent to/from LLM.
   * This is stored in the exact format needed for API calls, enabling
   * direct aggregation into Content[] for session resumption.
   * Contains: text, functionCall, functionResponse, thought parts, etc.
   *
   * 日本語
   * LLM へ送ったか LLM から受け取った Content オブジェクトです。role と parts を持ちます。API 呼び出しに必要な形のまま保存するため、セッションを再開するときに直接 Content[] にまとめられます。テキスト、functionCall、functionResponse、思考の要素などを含みます。
   */
  message?: Content;

  // Metadata fields (not part of API Content)
  //
  // 日本語
  // API の Content に含まれないメタデータです。

  /** Token usage statistics （トークンの使用量の集計です。） */
  usageMetadata?: GenerateContentResponseUsageMetadata;
  /** Model used for this response （この応答に使ったモデルです。） */
  model?: string;
  /** Hosted assistant batch synthesized from explicit user Skill invocations. （ユーザーが明示的に Skill を実行したときに補った、ホスト側のアシスタントの一括処理です。） */
  clientInitiatedSkills?: true;
  /** Effective session settings when user input reaches the recorder. （ユーザー入力が記録処理へ届いた時点で有効なセッション設定です。） */
  executionContext?: {
    modelId: string;
    authType?: string;
    approvalMode: ApprovalMode;
  };
  /** Context window size of the model used for this response （この応答に使ったモデルのコンテキスト枠の大きさです。） */
  contextWindowSize?: number;
  /**
   * Tool call metadata for UI recovery.
   * Contains enriched info (displayName, status, result, etc.) not in API format.
   *
   * 日本語
   * UI の復旧に使うツール呼び出しのメタデータです。API の形式にはない displayName、status、result などの補足情報を含みます。
   */
  toolCallResult?: Partial<ToolCallResponseInfo> & { status?: Status };

  /**
   * Payload for records that need non-API metadata. For chat compression, this
   * stores all data needed to reconstruct the compressed history without
   * mutating the original UI list.
   *
   * 日本語
   * API の形式にないメタデータを必要とする記録の内容です。チャットの圧縮では、元の UI の一覧に触れずに圧縮後の履歴を再構築するために必要なデータをすべて保存します。
   */
  systemPayload?:
    | ChatCompressionRecordPayload
    | SlashCommandRecordPayload
    | UiTelemetryRecordPayload
    | AtCommandRecordPayload
    | AttributionSnapshotPayload
    | CustomTitleRecordPayload
    | ParentSessionRecordPayload
    | SessionSourceRecordPayload
    | SessionModelRecordPayload
    | SessionExecutionEnginePayload
    | SessionApprovalModeRecordPayload
    | SessionWorkflowModeRecordPayload
    | NotificationRecordPayload
    | UserPromptRecordPayload
    | RewindRecordPayload
    | AgentBootstrapRecordPayload
    | AgentRetryRecordPayload
    | AgentSessionReadyRecordPayload
    | FileHistorySnapshotRecordPayload
    | UserTextElementsRecordPayload
    | SessionArtifactEventRecordPayload
    | SessionArtifactSnapshotRecordPayload
    | SessionSourcesSnapshot
    | GeneratedUiStateRecordPayload
    | BranchCheckpointRecordPayloadV1
    | GoalStateRecordPayloadV2
    | GoalTurnEndRecordPayload
    | TurnResultRecordPayload
    | AgentMessageRecordPayload
    | AgentMentionRecordPayload;

  /** Background subagent that produced this record (e.g. "explore-7f3c"). （この記録を作ったバックグラウンドサブエージェントです。たとえば "explore-7f3c" です。） */
  agentId?: string;
  /** Display name for the subagent (e.g. "Explore"). （サブエージェントの表示名です。たとえば "Explore" です。） */
  agentName?: string;
  /** UI hint for tools rendering subagent transcripts. （サブエージェントの会話記録を表示するツール用の UI 情報です。） */
  agentColor?: string;
  /** True for records produced by a subagent (a sidechain off the parent session). （サブエージェントが作った記録、つまり親セッションから分岐した記録の場合に true です。） */
  isSidechain?: boolean;
  /** Writer execution that produced this subagent round. （このサブエージェントのラウンドを記録した実行です。） */
  agentRunId?: string;
  /** Round number within agentRunId. （agentRunId 内でのラウンド番号です。） */
  agentRound?: number;
  /** Source kind for injected external input records. （外部から挿入した入力の記録の発生元の種類です。） */
  externalInputKind?: 'message' | 'notification';
  /**
   * Idempotency key of an `agent_mention` / `agent_message` record the daemon
   * asked for (`recordExternalAgentRecordStrict`). Persisted so a re-sent
   * request after a restart finds the record instead of writing a second one.
   *
   * 日本語
   * recordExternalAgentRecordStrict でデーモンが要求した agent_mention または agent_message の記録の冪等性キーです。再起動後に同じ要求を受けても二重に書かず、既存の記録を見つけられるように永続化します。
   */
  externalRecordKey?: string;

  /**
   * Set on every record of a forked session to record its lineage.
   * `sessionId` is the parent (source) session id; `messageUuid` is the
   * uuid of the equivalent message in the parent — the same value as
   * this record's `uuid`, since /branch copies each message verbatim
   * except for rewriting `sessionId` and rebuilding `parentUuid` by
   * write order.
   *
   * Written by /branch on every copied record; never consumed by any
   * feature at read time — it exists purely as per-message audit trail
   * so that when a record is inspected in isolation its origin is
   * self-contained (mirrors Claude Code's /branch behavior).
   *
   * 日本語
   * 分岐したセッションの各記録に設定する、分岐元の情報です。sessionId は親（分岐元）のセッション ID です。messageUuid は親での同じメッセージの UUID であり、この記録の uuid と同じです。/branch は sessionId を書き換え、書き込み順に parentUuid を組み立て直す以外、各メッセージをそのまま複製します。
   * /branch が複製したすべての記録に書きます。読み取り時に機能が参照することはありません。メッセージを一件だけ調べても由来が分かるようにする監査情報です。Claude Code の /branch の動作と同様です。
   */
  forkedFrom?: {
    sessionId: string;
    messageUuid: string;
  };
}

export interface NotificationRecordPayload {
  displayText: string;
  attachmentReferences?: UserPromptAttachmentReference[];
  backgroundTask?: {
    taskId: string;
    status: string;
    /** `peer`: a message from another session; `taskId` is the message id. （peer は別のセッションからのメッセージを表し、taskId がメッセージ ID です。） */
    kind: 'agent' | 'monitor' | 'shell' | 'workflow' | 'peer';
    toolUseId?: string;
    sourceTurnId?: string;
    /** Structured fields for i18n rendering (persisted for page refresh). （多言語表示に使う構造化フィールドです。ページを再読み込みしても使えるように永続化します。） */
    description?: string;
    commandLabel?: string;
    eventCount?: number;
    droppedLines?: number;
    fromSession?: { sessionId: string; workspaceCwd: string };
  };
}

export interface UserPromptRecordPayload {
  /**
   * Core/headless: submitted projection, otherwise expanded pre-hook text.
   * ACP: display projection or raw request text before expansion. ACP omits
   * this payload when no projection, references, or input annotations exist.
   *
   * 日本語
   * コアやヘッドレスでは、送信時の表示用の内容を保存し、なければフック前に展開したテキストを使います。ACP では表示用の内容か展開前の生の要求テキストを使います。表示用の内容、参照、入力の注記がすべてなければ、ACP はこのデータを省略します。
   */
  displayText: string;
  /** Sanitized hook context duplicated from the tagged model-bound part. （モデルへ送るタグ付きの要素から複製した、整形済みのフックのコンテキストです。） */
  hookContext: string;
  /** The Mod that submitted the prompt; the record's provenance says so too. （プロンプトを送信した Mod です。記録の provenance も同じ由来を示します。） */
  mod?: string;
  /** The Mod sent the prompt as the person's own words, so it is unframed. （Mod がユーザー自身の言葉としてプロンプトを送信した場合、外側の包みを付けません。） */
  asUser?: true;
  /** UI-only annotations; interpreted by transcript consumers, not the model. （UI 専用の注記です。モデルではなく、会話記録を利用する側が解釈します。） */
  inputAnnotations?: unknown[];
  /** Daemon-owned attachment references used to restore prompt previews. （プロンプトのプレビューを復元する際に使う、デーモン管理の添付ファイル参照です。） */
  attachmentReferences?: UserPromptAttachmentReference[];
  /** Original ACP resource references, independent of model-input expansion. （モデルへ渡す入力の展開とは別に保持する、元の ACP リソースの参照です。） */
  resourceLinks?: Array<Extract<ContentBlock, { type: 'resource_link' }>>;
}

export interface UserPromptAttachmentReference {
  type: 'image' | 'resource';
  attachmentId: string;
  mimeType: string;
  size: number;
}

export interface AgentBootstrapRecordPayload {
  /** Bootstrap kind for future-proof decoding. （将来も読み取れるように指定する、初期化の種類です。） */
  kind: 'fork';
  /**
   * Exact model-facing history prefix seeded before the agent emitted any
   * runtime events. For forks, this includes the inherited parent context and
   * the original first task prompt/user turn.
   *
   * 日本語
   * エージェントが実行時のイベントを一つも送る前に渡した、モデル向けの履歴の先頭部分です。分岐では親から引き継いだコンテキストと、元の最初の作業プロンプトまたはユーザーターンを含みます。
   */
  history: Content[];
  /**
   * Legacy launch-time system instruction. Current writers omit this field and
   * resume reconstructs the instruction from the current parent runtime.
   *
   * 日本語
   * 従来の形式で保存した起動時のシステム指示です。現在の記録処理では省略し、再開時に現在の親ランタイムから指示を再構築します。
   */
  systemInstruction?: string | Content;
  /**
   * Legacy launch-time tool declarations / allowlist. Current writers omit
   * this field and resume resolves tool names through the current registry.
   *
   * 日本語
   * 従来の形式で保存した起動時のツール宣言または許可リストです。現在の記録処理では省略し、再開時に現在のレジストリからツール名を解決します。
   */
  tools?: Array<string | FunctionDeclaration>;
}

export interface AgentSessionReadyRecordPayload {
  callId: string;
  subagentSessionReady: boolean;
}

export interface AgentRetryRecordPayload {
  /** 1-based attempt number this attach resumes with (2+ on a retry). （記録処理を再び取り付ける際に使う、1 から数えた試行番号です。再試行では 2 以上になります。） */
  attempt: number;
}

/**
 * Stored payload for chat compression checkpoints. This allows us to rebuild the
 * effective chat history on resume while keeping the original UI-visible history.
 *
 * NOTE: the payload carries `ChatCompressionInfo`, which has no
 * `compressionKind` — the 'summarize' vs 'fast' distinction (see
 * `CompressionProps.compressionKind` in cli's ui/types.ts) exists only on
 * ephemeral UI items today. If resume ever reconstructs compression markers
 * from this record, it must re-derive the kind; rebuilding every marker
 * kind-less and falling back to 'summarize' would misclassify fast markers
 * as truncation boundaries and re-introduce the silent pre-marker history
 * drop of #9320 on any session that ran /compress-fast before being resumed.
 *
 * 日本語
 * チャット圧縮のチェックポイントに保存するデータです。UI に表示する元の履歴を保ったまま、再開時にモデルが使う実際の履歴を再構築できます。
 * データにある ChatCompressionInfo は compressionKind を持ちません。'summarize' と 'fast' の区別（CLI の ui/types.ts の CompressionProps.compressionKind を参照）は、現在は一時的な UI 項目だけにあります。将来、この記録から圧縮マーカーを再構築する場合は、種別を再び判定する必要があります。種別なしで再構築して 'summarize' に戻すと、fast のマーカーが履歴の切り捨て位置と誤認され、再開前に /compress-fast を実行したセッションで、マーカーより前の履歴を通知なしに失う #9320 の問題が再発します。
 */
export interface ChatCompressionRecordPayload {
  /** Compression metrics/status returned by the compression service （圧縮サービスが返した圧縮の計測値と状態です。） */
  info: ChatCompressionInfo;
  /**
   * Snapshot of the new history contents that the model should see after
   * compression (summary turns + retained tail). Stored as Content[] for
   * resume reconstruction.
   *
   * 日本語
   * 圧縮後にモデルへ渡す新しい履歴のスナップショットです。要約ターンと保持した末尾の履歴を含みます。再開時の再構築用に Content[] として保存します。
   */
  compressedHistory: Content[];
  contextPrefixLength?: number;
  /** Generated summary and restore entries preceding any retained raw input. （保持した元の入力より先に置く、生成した要約と復元用の項目です。） */
  summaryPrefixLength?: number;
  /**
   * Prompt identities parallel to compressedHistory. The first retained model
   * response may carry its owning prompt's identity when that prompt was summarized.
   *
   * 日本語
   * compressedHistory の各項目と同じ位置にあるプロンプトの識別情報です。最初に残ったモデル応答に対応するプロンプトを要約した場合、その応答にプロンプトの識別情報が付くことがあります。
   */
  promptIds?: Array<string | null>;
  /** Internal directory context, without changing the model-facing snapshot. （モデル向けのスナップショットを変えずに保持する、内部のディレクトリ情報です。） */
  directoryContextIndices?: number[];
  completedToolCallIds?: string[];
}

export interface GoalTurnEndRecordPayload {
  toolCallId: string;
}

export interface SlashCommandRecordPayload {
  /** Whether this record represents the invocation or the resulting output. （この記録がコマンドの呼び出しか、結果の出力かを表します。） */
  phase: 'invocation' | 'result';
  /** Raw user-entered slash command (e.g., "/about"). （ユーザーが入力したスラッシュコマンドそのものです。たとえば "/about" です。） */
  rawCommand: string;
  /** Whether the visible slash-command invocation reached model history. （表示上のスラッシュコマンドの呼び出しが、モデルの履歴にも入ったかどうかです。） */
  sentToModel?: boolean;
  /**
   * Whether the UI intentionally hid this invocation from visible history,
   * so resume/preview reconstruction skips the user row as well.
   *
   * 日本語
   * この呼び出しを UI が表示用の履歴から意図的に除いたかどうかです。除いた場合は、再開やプレビューで履歴を組み立てる際もユーザーの行を省略します。
   */
  hiddenInvocation?: boolean;
  /**
   * History items the UI displayed for this command, in the same shape used by
   * the CLI (without IDs). Stored as plain objects for replay on resume.
   *
   * 日本語
   * このコマンドで UI に表示した履歴項目です。ID を除いた CLI と同じ構造を持ち、再開時の再生用に通常のオブジェクトとして保存します。
   */
  outputHistoryItems?: Array<Record<string, unknown>>;
}

/**
 * Stored payload for @-command replay.
 *
 * 日本語
 * @ コマンドの再生用に保存したデータです。
 */
export interface AtCommandRecordPayload {
  /** Files that were read for this @-command. （この @ コマンドで読み取ったファイルです。） */
  filesRead: string[];
  /** Status for UI reconstruction. （UI の再構築に使う状態です。） */
  status: 'success' | 'error';
  /** Optional result message for UI reconstruction. （UI の再構築に使う任意の結果メッセージです。） */
  message?: string;
  /** Raw user-entered @-command query (optional for legacy records). （ユーザーが入力した @ コマンドの元の問い合わせです。従来の記録では省略されることがあります。） */
  userText?: string;
}

/**
 * Source of a custom session title.
 * - `manual`: set by the user via `/rename` (or pre-2026 records without
 *   a source field — treated as manual for safety so auto can't overwrite
 *   a title a user deliberately chose).
 * - `auto`: generated by the session-title service from conversation text;
 *   safe to re-generate or be replaced by a manual rename.
 *
 * 日本語
 * セッションのカスタムタイトルの出所です。
 * manual はユーザーが /rename で設定したタイトルです。2026 年より前の出所を記録しない形式も、安全のため手動として扱い、意図して設定したタイトルの自動上書きを防ぎます。
 * auto はセッションタイトルのサービスが会話テキストから生成したタイトルです。再生成や手動の名前変更で上書きできます。
 */
export type TitleSource = 'manual' | 'auto';

/**
 * Stored payload for custom title set via /rename or auto-generation.
 *
 * 日本語
 * /rename または自動生成で設定したカスタムタイトルを保存する内容です。
 */
export interface CustomTitleRecordPayload {
  /** The custom title for the session （セッションのカスタムタイトルです。） */
  customTitle: string;
  /**
   * How this title was produced. Absent on legacy records — readers should
   * treat `undefined` as `'manual'` so existing user-set titles are never
   * replaced by auto-generation after an upgrade.
   *
   * 日本語
   * タイトルの生成方法です。従来の記録にはないため、読み取り側は undefined を 'manual' として扱い、更新後もユーザーが以前に付けたタイトルを自動生成で上書きしません。
   */
  titleSource?: TitleSource;
}

/**
 * Stored payload recording the session that spawned this one (a
 * `create_sub_session` caller). Immutable — written once, near the start of the
 * transcript. Lets a management UI link a sub-session back to its parent, and
 * survives a daemon restart via the session-list transcript scan.
 *
 * 日本語
 * create_sub_session を呼んでこのセッションを起動した、親セッションの情報を保存します。値は変わらないため、会話記録の先頭付近に一度だけ書きます。管理 UI で子から親へリンクでき、デーモンの再起動後もセッション一覧が会話記録を検索して見つけられます。
 */
export interface ParentSessionRecordPayload {
  /** Id of the session that spawned this one. （このセッションを起動した親セッションの ID です。） */
  parentSessionId: string;
}

/** Immutable attribution describing which integration created the session. （セッションを作った連携先を示す、後から変わらない作成元の情報です。） */
export interface SessionSourceRecordPayload {
  sourceType: string;
  sourceId?: string;
}

/** Last-wins binding of the model a daemon session should restore. （デーモンセッションが復元するモデルの対応付けです。最後の記録が優先されます。） */
export interface SessionModelRecordPayload {
  modelId: string;
  authType: string;
  baseUrl?: string;
  isRuntime?: boolean;
}

export interface SessionWorkflowModeRecordPayload {
  enabled: boolean;
}

export function isValidSessionWorkflowModePayload(
  payload: unknown,
): payload is SessionWorkflowModeRecordPayload {
  return (
    typeof payload === 'object' &&
    payload !== null &&
    !Array.isArray(payload) &&
    typeof (payload as SessionWorkflowModeRecordPayload).enabled === 'boolean'
  );
}

/** Last-wins approval state a daemon session should restore. （デーモンセッションが復元する承認状態です。最後の記録が優先されます。） */
export interface SessionApprovalModeRecordPayload {
  mode: ApprovalMode;
  prePlanMode?: ApprovalMode;
  planExecutionMode?: ApprovalMode;
}

interface SessionApprovalModeRecordCandidate {
  mode: ApprovalMode;
  prePlanMode?: unknown;
  planExecutionMode?: unknown;
}

const APPROVAL_MODE_VALUES = new Set<string>(Object.values(ApprovalMode));

function isApprovalMode(value: unknown): value is ApprovalMode {
  return typeof value === 'string' && APPROVAL_MODE_VALUES.has(value);
}

export function isValidSessionApprovalModePayload(
  payload: unknown,
): payload is SessionApprovalModeRecordCandidate {
  const candidate = payload as
    | SessionApprovalModeRecordCandidate
    | null
    | undefined;
  if (!isApprovalMode(candidate?.mode)) return false;
  if (candidate.mode !== ApprovalMode.PLAN) return true;
  return (
    (candidate.prePlanMode === undefined ||
      (isApprovalMode(candidate.prePlanMode) &&
        candidate.prePlanMode !== ApprovalMode.PLAN)) &&
    (candidate.planExecutionMode === undefined ||
      (isApprovalMode(candidate.planExecutionMode) &&
        candidate.planExecutionMode !== ApprovalMode.PLAN))
  );
}

export function normalizeSessionApprovalModePayload(
  payload: SessionApprovalModeRecordCandidate,
): SessionApprovalModeRecordPayload {
  if (payload.mode !== ApprovalMode.PLAN) {
    return { mode: payload.mode };
  }
  return {
    mode: ApprovalMode.PLAN,
    prePlanMode:
      isApprovalMode(payload.prePlanMode) &&
      payload.prePlanMode !== ApprovalMode.PLAN
        ? payload.prePlanMode
        : ApprovalMode.DEFAULT,
    ...(isApprovalMode(payload.planExecutionMode) &&
    payload.planExecutionMode !== ApprovalMode.PLAN
      ? { planExecutionMode: payload.planExecutionMode }
      : {}),
  };
}

export function sessionApprovalModePayloadsEqual(
  a: SessionApprovalModeRecordPayload,
  b: SessionApprovalModeRecordPayload,
): boolean {
  return (
    a.mode === b.mode &&
    a.prePlanMode === b.prePlanMode &&
    a.planExecutionMode === b.planExecutionMode
  );
}

export function isValidSessionModelPayload(
  payload: unknown,
): payload is SessionModelRecordPayload {
  const candidate = payload as SessionModelRecordPayload | null | undefined;
  return (
    typeof candidate?.modelId === 'string' &&
    Boolean(candidate.modelId.trim()) &&
    typeof candidate.authType === 'string' &&
    Boolean(candidate.authType.trim())
  );
}

export function normalizeSessionModelPayload(
  payload: SessionModelRecordPayload,
): SessionModelRecordPayload {
  const normalized: SessionModelRecordPayload = {
    modelId: stripRuntimeSnapshotPrefix(payload.modelId.trim()),
    authType: payload.authType.trim(),
  };
  if (payload.baseUrl !== undefined) {
    normalized.baseUrl = payload.baseUrl;
  }
  if (payload.isRuntime) {
    normalized.isRuntime = true;
  }
  return normalized;
}

export function sessionModelPayloadsEqual(
  a: SessionModelRecordPayload,
  b: SessionModelRecordPayload,
): boolean {
  return (
    a.modelId === b.modelId &&
    a.authType === b.authType &&
    (a.baseUrl ?? '') === (b.baseUrl ?? '') &&
    Boolean(a.isRuntime) === Boolean(b.isRuntime)
  );
}

/**
 * Stored payload for UI telemetry replay.
 *
 * 日本語
 * UI のテレメトリの再生用に保存する内容です。
 */
export interface UiTelemetryRecordPayload {
  uiEvent:
    | UiEvent
    | RequestLifecycleRecord
    | ToolLifecycleRecord
    | HookLifecycleRecord;
}

/**
 * Stored payload for attribution state snapshots.
 * Enables session persistence of AI contribution tracking.
 *
 * 日本語
 * 作成元情報の状態のスナップショットを保存する内容です。AI の寄与の追跡情報をセッションに永続化できます。
 */
export interface AttributionSnapshotPayload {
  snapshot: AttributionSnapshot;
}

/**
 * Stored payload for conversation rewind events.
 *
 * 日本語
 * 会話の巻き戻しイベントを保存する内容です。
 */
export interface RewindRecordPayload {
  /** Number of UI history items truncated. （UI の履歴から切り詰めた項目の件数です。） */
  truncatedCount: number;
}

/**
 * Stored payload for file history snapshot persistence.
 * Each entry records one or more snapshots for session resume.
 *
 * 日本語
 * ファイル履歴のスナップショットを永続化する内容です。各項目には、セッションの再開に必要な一つ以上のスナップショットを記録します。
 */
export interface FileHistorySnapshotRecordPayload {
  snapshots: SerializedFileHistorySnapshot[];
}

export interface UserTextElementsRecordPayload {
  content: string;
  textElements: unknown[];
}

/**
 * Cap (in UTF-16 code units) on the prompt / result text stored in a
 * `turn_result` record. Writers truncate and set the paired flag.
 *
 * 日本語
 * turn_result に保存するプロンプトと結果のテキストの上限です。UTF-16 のコード単位で数え、書き込み側は切り詰めた場合に対応するフラグを設定します。
 */
export const TURN_RESULT_TEXT_MAX_CHARS = 32_768;
export const TURN_RESULT_ERROR_MESSAGE_MAX_CHARS = 4_096;
export const TURN_RESULT_ERROR_CODE_MAX_CHARS = 256;
export const TURN_RESULT_IDENTIFIER_MAX_CHARS = 256;

export const TURN_RESULT_CODE_TEXT_TRUNCATED = 'RESULT_TEXT_TRUNCATED' as const;
export type TurnResultCode = typeof TURN_RESULT_CODE_TEXT_TRUNCATED;

export interface TurnResultErrorPayload {
  message: string;
  code?: string;
  messageTruncated?: boolean;
  codeTruncated?: boolean;
}

function readTurnResultErrorField(
  error: unknown,
  field: 'message' | 'code' | 'rpcCode',
): unknown {
  if (
    (typeof error !== 'object' || error === null) &&
    typeof error !== 'function'
  ) {
    return undefined;
  }
  try {
    return Reflect.get(error, field);
  } catch {
    return undefined;
  }
}

function truncateTurnResultErrorField(
  value: string,
  maxChars: number,
): { value: string; truncated: boolean } {
  return value.length > maxChars
    ? { value: value.slice(0, maxChars), truncated: true }
    : { value, truncated: false };
}

export function normalizeTurnResultError(
  error: unknown,
): TurnResultErrorPayload {
  const rawMessage = readTurnResultErrorField(error, 'message');
  let message =
    typeof rawMessage === 'string' && rawMessage.length > 0
      ? rawMessage
      : undefined;
  if (message === undefined) {
    try {
      const converted = String(error);
      if (converted.length > 0) message = converted;
    } catch {
      // Use the stable fallback below.
      //
      // 日本語
      // 下にある、結果が安定する代替処理を使います。
    }
  }
  const boundedMessage = truncateTurnResultErrorField(
    message ?? 'Unknown error',
    TURN_RESULT_ERROR_MESSAGE_MAX_CHARS,
  );

  const rawCode =
    readTurnResultErrorField(error, 'code') ??
    readTurnResultErrorField(error, 'rpcCode');
  const code =
    typeof rawCode === 'string' && rawCode.length > 0
      ? rawCode
      : typeof rawCode === 'number'
        ? String(rawCode)
        : undefined;
  const boundedCode =
    code === undefined
      ? undefined
      : truncateTurnResultErrorField(code, TURN_RESULT_ERROR_CODE_MAX_CHARS);

  return {
    message: boundedMessage.value,
    ...(boundedMessage.truncated ? { messageTruncated: true } : {}),
    ...(boundedCode ? { code: boundedCode.value } : {}),
    ...(boundedCode?.truncated ? { codeTruncated: true } : {}),
  };
}

/**
 * Settled outcome of one admitted prompt, appended at turn settle so
 * pollable turn-status queries survive daemon restarts. `state`
 * distinguishes normal completion (`completed`, with `stopReason`),
 * user/abort cancellation (`cancelled`), and failure (`error`).
 *
 * 日本語
 * 受け付けた一件のプロンプトの確定結果です。ターン終了時に追記し、デーモンを再起動してもターンの状態を照会できるようにします。state は通常の完了（stopReason 付きの completed）、ユーザー操作や中止による cancelled、失敗の error を区別します。
 */
export interface TurnResultRecordPayload {
  promptId: string;
  state: 'completed' | 'cancelled' | 'error';
  stopReason?: string;
  error?: TurnResultErrorPayload;
  /** Epoch ms the turn started executing (agent clock). （ターンが実行を始めた時刻です。エージェントの時計で、エポックからのミリ秒を記録します。） */
  startedAt?: number;
  /** Epoch ms the cancellation signal was received (agent clock). （キャンセルのシグナルを受け取った時刻です。エージェントの時計で、エポックからのミリ秒を記録します。） */
  cancelledAt?: number;
  /** Explicit user intent; legacy timestamps alone do not establish it. （ユーザーが明示した操作意図です。従来のタイムスタンプだけでは判断できません。） */
  cancelReason?: 'user';
  /** Epoch ms the turn settled (agent clock). （ターンの結果が確定した時刻です。エージェントの時計で、エポックからのミリ秒を記録します。） */
  endedAt: number;
  promptText?: string;
  promptTextTruncated?: boolean;
  resultText?: string;
  resultTruncated?: boolean;
  resultCode?: TurnResultCode;
  originatorClientId?: string;
}

export function isTurnResultRecordPayload(
  value: unknown,
): value is TurnResultRecordPayload {
  if (typeof value !== 'object' || value === null) return false;
  const payload = value as Record<string, unknown>;
  if (
    typeof payload['promptId'] !== 'string' ||
    payload['promptId'].length === 0 ||
    payload['promptId'].length > TURN_RESULT_IDENTIFIER_MAX_CHARS ||
    !['completed', 'cancelled', 'error'].includes(payload['state'] as string) ||
    typeof payload['endedAt'] !== 'number' ||
    !Number.isFinite(payload['endedAt'])
  ) {
    return false;
  }
  const optionalString = (field: string, maxChars?: number) => {
    const fieldValue = payload[field];
    return (
      fieldValue === undefined ||
      (typeof fieldValue === 'string' &&
        (maxChars === undefined || fieldValue.length <= maxChars))
    );
  };
  const optionalBoolean = (field: string) =>
    payload[field] === undefined || typeof payload[field] === 'boolean';
  const optionalTimestamp = (field: string) =>
    payload[field] === undefined ||
    (typeof payload[field] === 'number' && Number.isFinite(payload[field]));
  if (
    !optionalString('stopReason', TURN_RESULT_IDENTIFIER_MAX_CHARS) ||
    !optionalTimestamp('startedAt') ||
    !optionalTimestamp('cancelledAt') ||
    (payload['cancelReason'] !== undefined &&
      (payload['cancelReason'] !== 'user' ||
        payload['state'] !== 'cancelled' ||
        payload['cancelledAt'] === undefined)) ||
    !optionalString('promptText', TURN_RESULT_TEXT_MAX_CHARS) ||
    !optionalBoolean('promptTextTruncated') ||
    !optionalString('resultText', TURN_RESULT_TEXT_MAX_CHARS) ||
    !optionalBoolean('resultTruncated') ||
    !optionalString('originatorClientId', TURN_RESULT_IDENTIFIER_MAX_CHARS) ||
    (payload['resultCode'] !== undefined &&
      (payload['resultCode'] !== TURN_RESULT_CODE_TEXT_TRUNCATED ||
        payload['resultTruncated'] !== true))
  ) {
    return false;
  }
  const error = payload['error'];
  if (error === undefined) return payload['state'] !== 'error';
  if (
    payload['state'] !== 'error' ||
    typeof error !== 'object' ||
    error === null
  ) {
    return false;
  }
  const fields = error as Record<string, unknown>;
  return (
    typeof fields['message'] === 'string' &&
    fields['message'].length > 0 &&
    fields['message'].length <= TURN_RESULT_ERROR_MESSAGE_MAX_CHARS &&
    (fields['code'] === undefined ||
      (typeof fields['code'] === 'string' &&
        fields['code'].length > 0 &&
        fields['code'].length <= TURN_RESULT_ERROR_CODE_MAX_CHARS)) &&
    (fields['messageTruncated'] === undefined ||
      typeof fields['messageTruncated'] === 'boolean') &&
    (fields['codeTruncated'] === undefined ||
      typeof fields['codeTruncated'] === 'boolean')
  );
}

export interface ChatRecordingFailureEvent {
  sessionId: string;
  error: Error;
}

export type ChatRecordingFailureListener = (
  event: ChatRecordingFailureEvent,
) => void | Promise<void>;

interface StrictRecordAppendOptions {
  updateActiveTail?: boolean;
  expectedBranchGeneration?: number;
  afterWrite?: (legacyConversationFile?: string) => void;
  projectPromptTitle?: boolean;
}

interface BufferedRecordAppend {
  record: ChatRecord;
  options: StrictRecordAppendOptions | undefined;
  resolve?: () => void;
  reject?: (error: unknown) => void;
}

interface TranscriptTopologyFence {
  buffered: BufferedRecordAppend[];
}

export interface BranchCheckpointCursor {
  recordId: string | null;
  activeRecordCount: number;
  pendingToolCalls: readonly BranchToolCallIdentity[];
}

export interface ChatRecordingRestoreState {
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
}

/**
 * Service for recording the current chat session to disk.
 *
 * This service provides comprehensive conversation recording that captures:
 * - All user and assistant messages
 * - Tool calls and their execution results
 * - Token usage statistics
 * - Assistant thoughts and reasoning
 *
 * **API Design:**
 * - `recordUserMessage()` - Queues a user message for recording
 * - `recordAssistantTurn()` - Queues an assistant turn with all data
 * - `recordToolResult()` - Queues tool results for recording
 *
 * **Storage Format:** JSONL files with tree-structured records.
 * Each record has uuid/parentUuid fields enabling:
 * - Append-only writes (never rewrite the file)
 * - Linear history reconstruction
 * - Future conversation branching (fork from any historical point)
 *
 * File location: ~/.qwen/tmp/<project_id>/chats/
 *
 * For session management (list, load, remove), use SessionService.
 *
 * 日本語
 * 現在のチャットセッションをディスクへ記録するサービスです。
 * ユーザーとアシスタントのすべてのメッセージ、ツール呼び出しと実行結果、トークン使用量、アシスタントの思考と推論を記録します。
 * recordUserMessage() はユーザーメッセージを、recordAssistantTurn() はデータ一式を含むアシスタントターンを、recordToolResult() はツール結果を、それぞれ記録のキューに入れます。
 * 記録はツリー構造を持つ JSONL ファイルです。各記録の uuid と parentUuid により、ファイルを全体で書き直さずに追記し、直線状の履歴を再構築できます。将来は過去の任意の位置から会話を分岐できます。
 * ファイルの配置は ~/.qwen/tmp/<project_id>/chats/ です。セッションの一覧、読み込み、削除には SessionService を使います。
 */
export class ChatRecordingService {
  /** UUID of the active logical tail, including records queued for writing. （書き込み待ちの記録も含め、現行の論理上の末尾を示す UUID です。） */
  private lastRecordUuid: string | null = null;
  /** Bumped whenever the active branch is replaced (rewind, reset). （巻き戻しやリセットで現行の分岐を置き換えるたびに増やします。） */
  private branchGeneration = 0;
  private branchCancellation?: AbortController;
  /** UUID of the last active-tail record confirmed written to disk. （ディスクへの書き込みを確認した、現行の末尾の最後の記録の UUID です。） */
  private lastPersistedRecordUuid: string | null = null;
  /** Active chain mirrored in memory so end-of-turn validation is incremental. （ターン終了時に差分だけを検証できるよう、現行の連鎖をメモリにも保持します。） */
  private activeBranchRecords: ChatRecord[] = [];
  /** Parent of the first mirrored record, or the restored tail before appends. （メモリに保持した最初の記録の親です。追記前に末尾を復元した場合はその値です。） */
  private activeBranchBaseUuid: string | null = null;
  /** Unclosed tool calls at the current active tail. （現行の履歴の末尾までに閉じていないツール呼び出しです。） */
  private pendingBranchToolCalls: BranchToolCallIdentity[] = [];
  private readonly config: Config;
  /**
   * Tracks the `lastRecordUuid` value just before each user turn was recorded.
   * Used by {@link rewindRecording} to re-root the parentUuid chain so that
   * rewound messages end up on a dead branch in the tree, making
   * `reconstructHistory()` skip them automatically on resume.
   *
   * Index `i` holds the active tail UUID observed before the (i+1)th user
   * message was queued. For example, `turnParentUuids[0]` is the UUID right
   * before the very first user message (often `null` or the startup context
   * record).
   *
   * 日本語
   * 各ユーザーターンを記録する直前の lastRecordUuid の値を追跡します。rewindRecording が parentUuid の連鎖の起点を変えると、巻き戻したメッセージは参照されない分岐に移り、再開時の reconstructHistory() が自動で除外します。
   * インデックス i は、i+1 件目のユーザーメッセージをキューへ入れる前に観測した現行の末尾の UUID です。たとえば turnParentUuids[0] は最初のユーザーメッセージの直前の UUID です。多くの場合は null か、起動時のコンテキストの記録です。
   */
  private turnParentUuids: Array<string | null> = [];
  private turnPromptIds: Array<string | undefined> = [];
  private turnDaemonPromptIds: Array<string | undefined> = [];
  private chatsDirEnsured = false;
  private cachedConversationFile: string | undefined;
  private prefixUuidBloom: PromptUuidBloomState | undefined;
  private prefixUuidBloomPath: string | undefined;
  private prefixHash: Hash | undefined;
  private prefixHashOffset = 0;
  private prefixExpectedSize = 0;
  private prefixFileIdentity: { dev: number; ino: number } | undefined;
  private prefixExpectedMtimeMs: number | undefined;
  private prefixBloomNeedsResize = false;
  private rejectedSidecarSignature: string | undefined;
  private legacyArchiveGeneration?: { filePath: string; value?: string };
  private pendingPromptTitleProjections = 0;
  /** Session identity pinned by `pinSessionIdentity` at rotation time. （記録先の切り替え時に pinSessionIdentity で固定したセッションの識別情報です。） */
  private pinnedSessionId: string | undefined;
  private state:
    | 'inactive'
    | 'active'
    | 'closing'
    | 'closed'
    | 'integrity_failed' = 'inactive';
  private binding:
    | {
        readonly sessionId: string;
        readonly lease: SessionWriterLease;
      }
    | undefined;
  /** Serializes appends and authoritative read barriers. Always settles. （追記と、確定済みの記録を読むための待ち合わせを直列化します。常に完了します。） */
  private operationTail: Promise<void> = Promise.resolve();
  private acceptingWrites = false;
  private closePromise: Promise<void> | undefined;
  private handoffRequested = false;
  /** Prevents asynchronous metadata writers from becoming checkpoint siblings. （非同期のメタデータ書き込みが、チェックポイントと同じ親にぶら下がるのを防ぎます。） */
  private topologyFence: TranscriptTopologyFence | undefined;
  private readonly deletedTelemetryPromptIds = new Set<string>();
  private readonly deletedTelemetryCallIds = new Set<string>();
  private readonly invalidatedHookExecutions = new Set<string>();
  private readonly pendingHookTurnParents = new Map<string, string | null>();
  /** First async JSONL write failure; permanently degrades this recorder. （非同期の JSONL 書き込みで最初に発生した失敗です。この記録処理は以降も機能が制限された状態になります。） */
  private writeFailure: Error | undefined;
  private integrityFailure: Error | undefined;
  private readonly writerLeaseRequired: boolean;
  /**
   * `externalRecordKey` -> record of the active chain, built from the
   * transcript on first use and extended by every external record written.
   *
   * 日本語
   * externalRecordKey と現行の連鎖の記録を対応付けます。最初に使うときに会話記録から作り、その後は外部記録を書くたびに追加します。
   */
  private externalRecordIndex: Map<string, ExternalAgentRecordRef> | undefined;
  private externalRecordIndexLoad:
    | Promise<Map<string, ExternalAgentRecordRef>>
    | undefined;
  /** Bumped whenever recorder state is rebuilt; a stale index load is dropped. （記録処理の状態を再構築するたびに増やし、古い状態から読み込んだインデックスを破棄します。） */
  private externalRecordIndexGeneration = 0;
  /** In-memory cache of the current session's custom title (for re-append on exit) （現在のセッションのカスタムタイトルのメモリキャッシュです。終了時の追記で使います。） */
  private currentCustomTitle: string | undefined;
  /**
   * Source of {@link currentCustomTitle}. `undefined` on legacy records that
   * pre-date the `titleSource` field — that's treated as manual everywhere
   * (safe default) without rewriting the persisted record.
   *
   * 日本語
   * currentCustomTitle の出所です。titleSource ができる前の記録は undefined のため、安全側に倒して手動として扱います。永続化した記録は書き換えません。
   */
  private currentTitleSource: TitleSource | undefined;
  /** Parent session id once recorded, so {@link recordParentSession} is
   * idempotent — a bridge retry (after a failed response) must not append a
   *
   * 日本語
   * 記録後に保持する親セッション ID です。recordParentSession を繰り返し呼んでも同じ結果にします。応答が失敗してつなぎの処理を再試行しても、変わらない同じ親子関係について parent_session を二度追記しません。
   * second `parent_session` record for the same immutable lineage. */
  private currentParentSessionId: string | undefined;
  /** Immutable creator attribution once recorded. （記録後も変わらない作成元の情報です。） */
  private currentSourceType: string | undefined;
  private currentSourceId: string | undefined;
  /** Last-wins daemon session model binding, used to skip duplicate writes. （デーモンセッションのモデルの対応付けです。最後の値を保持し、同じ値の書き込みを省略します。） */
  private currentSessionModel: SessionModelRecordPayload | undefined;
  private currentSessionWorkflowMode: boolean | undefined;
  /** Last-wins daemon session approval state, used to skip duplicate writes. （デーモンセッションの承認状態です。最後の値を保持し、同じ値の書き込みを省略します。） */
  private currentSessionApprovalMode:
    | SessionApprovalModeRecordPayload
    | undefined;
  private readonly userDisplayTextsForTitle: Array<string | null | undefined> =
    [];
  /**
   * Set when the recorder attached through the projected restore, which
   * carries no record stream. The session's first prompt (if any) is unknown
   * there, so a later prompt must not become its label.
   *
   * 日本語
   * 記録のストリームを持たない、整形済みの復元データから記録処理を取り付けたときに設定します。その経路ではセッションの最初のプロンプトが分からないため、後から届いたプロンプトをセッションの名前にしてはいけません。
   */
  private firstPromptUnknown = false;
  // The Mods' prompts as the model read them, which a title drawn from the
  // conversation leaves out, as the projection does.
  //
  // 日本語
  // モデルが読んだ形の Mod のプロンプトを保持します。
  // 会話からタイトルを作るときは、表示用の整形と同じようにこれらを除きます。
  private readonly modPromptKeysForTitle = new Set<string>();
  /**
   * How many auto-title attempts have been made this process.
   *
   * We don't commit to "one attempt per session" because the first assistant
   * turn may be a pure tool-call with no user-visible text (e.g., the model
   * opens with a search) — the title service returns null, and we'd waste
   * the whole session's chance on a turn that never had a shot. Instead we
   * retry for a handful of turns until either the title lands or we hit the
   * cap, which protects against a persistently failing fast-model looping
   * on every turn. {@link AUTO_TITLE_ATTEMPT_CAP} sets the ceiling.
   *
   * 日本語
   * このプロセスで自動タイトルを試した回数です。
   * 最初のアシスタントターンが検索などのツール呼び出しだけで、ユーザーに表示するテキストがないことがあります。この場合はタイトルのサービスが null を返すので、セッションにつき一度に限ると生成できない時点で試行を使い切ります。タイトルが付くか上限に達するまで、数ターンにわたって再試行します。高速モデルが失敗し続けても毎ターン実行しないよう、AUTO_TITLE_ATTEMPT_CAP で上限を指定します。
   */
  private autoTitleAttempts = 0;
  /**
   * AbortController for the in-flight auto-title LLM call, or `undefined`
   * when no generation is pending. Doubles as the in-flight guard — a
   * defined controller means "one is running; don't launch another".
   * Stored on the instance so {@link finalize} (called on session switch
   * and shutdown) can cancel a pending call cleanly rather than letting
   * it burn tokens after the session has already moved on.
   *
   * 日本語
   * 進行中の自動タイトル生成の LLM 呼び出しを制御する AbortController です。生成中でなければ undefined です。値があれば新しい生成を開始しないための印にもなります。セッション切り替えやシャットダウン時の finalize で保留中の呼び出しを中止し、セッションの移動後にトークンを消費しないよう、インスタンスに保持します。
   */
  private autoTitleController: AbortController | undefined;
  /** Explicit title writes waiting to settle; background auto-title defers. （完了を待っている明示的なタイトル書き込みです。その間、バックグラウンドの自動生成は待機します。） */
  private pendingExplicitTitleWrites = 0;
  /** Title writes whose durable result and final cached value are unresolved. （永続化の結果とキャッシュの最終値がまだ決まっていないタイトルの書き込みです。） */
  private pendingTitleWrites = 0;
  /** Source writes whose durable result and cached value are unresolved. （永続化の結果とキャッシュの値がまだ決まっていない作成元情報の書き込みです。） */
  private pendingSourceWrites = 0;

  /**
   * JSON-serialized form of the most recent attribution snapshot accepted for
   * recording, used to deduplicate identical writes on every non-retry
   * turn. Without this, sessions that touch many files would write a
   * full duplicate of the entire snapshot to the JSONL on every turn,
   * inflating the on-disk session and making `/resume` slower to
   * hydrate.
   *
   * 日本語
   * 直近で記録を受け付けた作成元情報のスナップショットを、JSON にシリアライズして保持します。再試行以外の各ターンで、同じ内容の書き込みを省くために使います。多数のファイルを扱うセッションでは、この判定がなければターンごとにスナップショット全体を JSONL に重複して書き、ディスク上のセッションが膨らんで /resume の復元が遅くなります。
   */
  private lastAttributionSnapshotJson: string | undefined;
  private cachedGitBranch:
    | { cwd: string; branch: string | undefined }
    | undefined;

  /**
   * Approximate bytes of JSONL content accepted after the last
   * `custom_title` record in the ordered writer queue. Used by the title
   * re-anchor invariant: once enough non-title content accumulates
   * past the last anchor, {@link appendRecord} re-appends a fresh
   * `custom_title` to EOF so the picker's tail-window scan
   * ({@link readSessionTitleFromFile}) keeps finding it.
   *
   * Without this, a long agentic turn that streams >64KB of tool
   * output could push the only `custom_title` record past the 64KB
   * tail window, forcing the picker into a head-window fallback (or
   * returning undefined if the title is beyond both windows).
   *
   * 日本語
   * 順序付きの書き込みキューで、最後の custom_title 記録より後に受け付けた JSONL のおおよそのバイト数です。タイトル以外の内容が十分に増えた時点で appendRecord が新しい custom_title をファイルの末尾へ追記し、セッション選択画面の末尾からの読み取り（readSessionTitleFromFile）がタイトルを見つけ続けられるようにします。
   * たとえば長いエージェントターンが 64 KB を超えるツール出力を流すと、唯一の custom_title の記録が末尾の 64 KB より手前になることがあります。再追記がなければ、選択画面はファイルの先頭を調べ直し、タイトルがどちらの範囲にもなければ undefined を返します。
   */
  private bytesSinceTitleAnchor = 0;
  private hasNonTitleContentSinceTitleAnchor = false;
  private bytesSinceSourceAnchor = 0;

  constructor(
    config: Config,
    private readonly onWriteFailure?: ChatRecordingFailureListener,
    writerLeaseRequired = config.isSessionWriterLeaseEnabled?.() ??
      config.getExperimentalZedIntegration?.() ??
      true,
    restoreState?: ChatRecordingRestoreState,
  ) {
    this.config = config;
    this.writerLeaseRequired = writerLeaseRequired;
    const resumed = config.getResumedSessionData();
    if (!restoreState && !resumed) {
      this.prefixUuidBloom = createPromptUuidBloom(1024);
      this.prefixUuidBloomPath = undefined;
    }
    if (writerLeaseRequired) {
      this.lastRecordUuid =
        restoreState?.lastCompletedUuid ?? resumed?.lastCompletedUuid ?? null;
      this.lastPersistedRecordUuid = this.lastRecordUuid;
    } else {
      this.state = 'active';
      this.acceptingWrites = true;
      if (restoreState || resumed) this.captureLegacyArchiveGeneration();
      if (restoreState) {
        this.restoreProjectedState(restoreState);
      } else {
        this.restoreSessionState(
          resumed
            ? {
                conversation: resumed.conversation ?? { messages: [] },
                lastCompletedUuid: resumed.lastCompletedUuid,
              }
            : undefined,
          resumed ? this.readPersistedTitleInfo() : undefined,
        );
      }
    }
  }

  private readPersistedTitleInfo():
    | { title?: string; source?: TitleSource }
    | undefined {
    try {
      return this.config
        .getSessionService()
        .getSessionTitleInfo(this.config.getSessionId());
    } catch {
      return undefined;
    }
  }

  /**
   * Returns the current custom title, if any. Read-only accessor for
   * callers (e.g. auto-title trigger) that need to know whether a title is
   * already set before attempting generation.
   *
   * 日本語
   * 現在のカスタムタイトルがあれば返します。自動生成の起動処理など、生成を試す前にタイトルが設定済みか知りたい呼び出し元向けの、読み取り専用の取得処理です。
   */
  getCurrentCustomTitle(): string | undefined {
    return this.currentCustomTitle;
  }

  /**
   * Returns the source of the current custom title, or `undefined` when no
   * title is set.
   *
   * 日本語
   * 現在のカスタムタイトルの出所を返します。タイトルが未設定なら undefined です。
   */
  getCurrentTitleSource(): TitleSource | undefined {
    return this.currentTitleSource;
  }

  /**
   * Returns the session ID.
   *
   * 日本語
   * セッション ID を返します。
   * @returns The session ID.
   */
  private getSessionId(): string {
    return (
      this.binding?.sessionId ??
      this.pinnedSessionId ??
      this.config.getSessionId()
    );
  }

  private ensureChatsDir(): string {
    const chatsDir = path.join(this.config.storage.getProjectDir(), 'chats');
    if (this.chatsDirEnsured) return chatsDir;
    try {
      fs.mkdirSync(chatsDir, { recursive: true });
      this.chatsDirEnsured = true;
    } catch {
      // The file creation below reports the actionable error.
      //
      // 日本語
      // 対処方法が分かるエラーは、後続のファイル作成処理で報告します。
    }
    return chatsDir;
  }

  /** Resolve the existing local transcript without initializing a writer. （書き込み処理を初期化せず、すでにあるローカルの会話記録を解決します。） */
  async getExistingTranscriptPath(): Promise<string | undefined> {
    try {
      const sessionId = this.getSessionId();
      const lease = this.binding?.lease;
      if (
        this.managedSink ||
        this.config.getExecutionEnvironment?.() ||
        this.config.getFileSystemService?.()?.textFileIo ||
        this.state !== 'active' ||
        !this.acceptingWrites ||
        this.writeFailure ||
        sessionId !== this.config.getSessionId() ||
        (this.writerLeaseRequired && !lease) ||
        lease?.isReleased
      )
        return undefined;
      const filename = `${sessionId}.jsonl`;
      // An exact grep glob must remain a literal basename, even if an SDK
      // caller bypassed CLI session ID validation.
      //
      // 日本語
      // grep で完全一致を探すときは、glob に渡すファイル名をリテラルのベース名に保ちます。
      // SDK の呼び出し元から渡された ID にも、同じ制約を適用します。
      if (
        !/^[a-zA-Z0-9._-]+$/.test(sessionId) ||
        path.basename(filename) !== filename
      ) {
        return undefined;
      }
      const transcriptPath = path.join(
        this.config.storage.getProjectDir(),
        'chats',
        filename,
      );
      if (
        !path.isAbsolute(transcriptPath) ||
        (lease && lease.transcriptPath !== transcriptPath) ||
        (this.cachedConversationFile &&
          this.cachedConversationFile !== transcriptPath)
      )
        return undefined;
      const stat = fs.lstatSync(transcriptPath);
      if (!stat.isFile() || stat.size === 0) return undefined;
      await lease?.assertOwnedAndUnchanged();
      if (sessionId !== this.config.getSessionId() || this.state !== 'active') {
        return undefined;
      }
      return readManagedExecutionEvidenceSync(transcriptPath) === false
        ? transcriptPath
        : undefined;
    } catch {
      // The hint is optional; a missing or unreadable transcript is no error.
      //
      // 日本語
      // ヒントは任意です。会話記録が存在しない、または読めない場合もエラーにはなりません。
      return undefined;
    }
  }

  private captureLegacyArchiveGeneration() {
    const filePath = path.join(
      this.config.storage.getProjectDir(),
      'chats',
      `${this.getSessionId()}.jsonl`,
    );
    if (this.legacyArchiveGeneration?.filePath !== filePath) {
      this.legacyArchiveGeneration = {
        filePath,
        value: readSessionArchiveGeneration(filePath),
      };
    }
    return this.legacyArchiveGeneration;
  }

  private ensureConversationFile(): string {
    if (this.cachedConversationFile) return this.cachedConversationFile;
    this.ensureChatsDir();
    const { filePath, value } = this.captureLegacyArchiveGeneration();
    // The async writer validates the archive epoch before writing. Only
    // creation needs the lock here; an existing file needs no mutation.
    //
    // 日本語
    // 非同期の書き込み処理は、書く前にアーカイブの世代を検証します。
    // ここでは作成だけにロックが必要で、既存のファイルは変更する必要がありません。
    if (!fs.existsSync(filePath)) {
      try {
        withSessionArchiveWriteLockSync(filePath, () => {
          assertSessionArchiveGeneration(filePath, value);
          this.createConversationFile(filePath);
        });
      } catch (error) {
        if (error instanceof SessionTranscriptChangedError) {
          throw this.enterWriteFailure(error, this.getSessionId());
        }
        if ((error as NodeJS.ErrnoException).code !== 'ELOCKED') throw error;
        // Another writer is initializing, or maintenance is in progress.
        // Defer the create to the queued write's async lock instead of
        // dropping the first record on otherwise healthy contention.
        //
        // 日本語
        // 別の書き込み処理が初期化中か、メンテナンスが進行しています。
        // 健全な競合で最初の記録を捨てないよう、
        // キューに入った書き込みが非同期でロックを取得するまで作成を延期します。
        return filePath;
      }
    }
    this.cacheConversationFile(filePath);
    return filePath;
  }

  private createConversationFile(filePath: string): void {
    try {
      fs.writeFileSync(filePath, '', { flag: 'wx', encoding: 'utf8' });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(
          `Failed to create conversation file at ${filePath}: ${message}`,
        );
      }
    }
  }

  private cacheConversationFile(filePath: string): void {
    if (isManagedExecutionTranscriptSync(filePath)) {
      throw new SessionExecutionEngineError(
        this.getSessionId(),
        'belongs to managed, cannot record with legacy',
      );
    }
    // A Config storage rotation may have happened while this write queued.
    //
    // 日本語
    // 書き込みが待機している間に、Config の保存先が切り替わった可能性があります。
    if (this.legacyArchiveGeneration?.filePath === filePath) {
      this.cachedConversationFile = filePath;
    }
  }

  private titleSidecarPath(legacyConversationFile?: string): string {
    return sessionTitleSidecarPath(
      legacyConversationFile
        ? path.dirname(legacyConversationFile)
        : this.ensureChatsDir(),
      legacyConversationFile
        ? path.basename(legacyConversationFile, '.jsonl')
        : this.getSessionId(),
    );
  }

  private artifactSummarySidecarPath(): string {
    return sessionArtifactSummarySidecarPath(
      this.ensureChatsDir(),
      this.getSessionId(),
    );
  }

  private resolvePromptTimeTranscriptPath(
    legacyConversationFile?: string,
  ): string | undefined {
    if (legacyConversationFile) return legacyConversationFile;
    if (this.binding?.lease.transcriptPath) {
      return this.binding.lease.transcriptPath;
    }
    if (!this.config?.storage) return undefined;
    return path.join(this.ensureChatsDir(), `${this.getSessionId()}.jsonl`);
  }

  private promptTimeSidecarPath(
    legacyConversationFile?: string,
  ): string | undefined {
    const transcriptPath = this.resolvePromptTimeTranscriptPath(
      legacyConversationFile,
    );
    if (!transcriptPath) return undefined;
    return sessionPromptTimeSidecarPath(
      path.dirname(transcriptPath),
      path.basename(transcriptPath, '.jsonl'),
    );
  }

  private clearPrefixUuidBloom(): void {
    this.prefixUuidBloom = undefined;
    this.prefixUuidBloomPath = undefined;
    this.prefixHash = undefined;
    this.prefixHashOffset = 0;
    this.prefixExpectedSize = 0;
    this.prefixFileIdentity = undefined;
    this.prefixExpectedMtimeMs = undefined;
    this.prefixBloomNeedsResize = false;
    this.rejectedSidecarSignature = undefined;
  }

  private matchesExpectedPrefixFile(stats: fs.Stats | undefined): boolean {
    if (
      this.prefixExpectedSize === 0 &&
      this.prefixFileIdentity === undefined
    ) {
      return !stats || stats.size === 0;
    }
    return (
      stats !== undefined &&
      typeof stats.size === 'number' &&
      this.prefixFileIdentity !== undefined &&
      stats.size === this.prefixExpectedSize &&
      stats.dev === this.prefixFileIdentity.dev &&
      stats.ino === this.prefixFileIdentity.ino &&
      stats.mtimeMs === this.prefixExpectedMtimeMs
    );
  }

  private async catchUpPrefixStateFromSidecarAsync(
    transcriptPath: string,
    existing: {
      snapshotSize: number;
      prefixSha256: string;
      prefixUuidBloom: { bits: string; hashes: number; count: number };
    },
    targetStats: fs.Stats,
  ): Promise<
    'caught_up' | 'bloom_ceiling' | 'verified_prefix_only' | 'unverified'
  > {
    const targetSize = targetStats.size;
    const hash = await this.seedVerifiedPrefixHashAsync(
      transcriptPath,
      existing.snapshotSize,
      existing.prefixSha256,
      true,
    );
    if (!hash) return 'unverified';
    const bloom = decodePromptUuidBloom(existing.prefixUuidBloom);
    if (!bloom) return 'unverified';

    const expectedTailBytes = targetSize - existing.snapshotSize;
    if (expectedTailBytes <= 0) return 'unverified';

    let tailBytes = 0;
    let remainder = '';
    let parseComplete = true;
    const decoder = new StringDecoder('utf8');
    const stream = fs.createReadStream(transcriptPath, {
      start: existing.snapshotSize,
      end: targetSize - 1,
      highWaterMark: 256 * 1024,
    });
    const processLine = (rawLine: string): void => {
      const trimmed = rawLine.trim();
      if (trimmed.length === 0) return;
      const parsed = jsonl.parseLineTolerantWithIntegrity<unknown>(
        trimmed,
        transcriptPath,
      );
      if (!parsed.complete) {
        parseComplete = false;
        return;
      }
      for (const value of parsed.records) {
        if (
          typeof value === 'object' &&
          value !== null &&
          typeof (value as { uuid?: unknown }).uuid === 'string' &&
          (value as { uuid: string }).uuid.length > 0
        ) {
          addPromptUuidToBloom(bloom, (value as { uuid: string }).uuid);
        }
      }
    };
    try {
      for await (const chunk of stream) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if (buffer.length > 0) {
          hash.update(buffer);
          tailBytes += buffer.length;
          const text = remainder + decoder.write(buffer);
          const lines = text.split('\n');
          remainder = lines.pop() ?? '';
          for (const rawLine of lines) {
            processLine(rawLine);
            if (!parseComplete) {
              stream.destroy();
              break;
            }
          }
          if (!parseComplete) break;
        }
      }
      if (parseComplete) {
        const flushed = remainder + decoder.end();
        if (flushed.trim().length > 0) {
          processLine(flushed);
        }
      }
    } catch {
      return 'verified_prefix_only';
    } finally {
      stream.destroy();
    }
    if (!parseComplete || tailBytes !== expectedTailBytes) {
      return 'verified_prefix_only';
    }

    if (
      bloom.count > PROMPT_UUID_BLOOM_MAX_ITEMS ||
      (bloom.count > bloom.buffer.length &&
        bloom.buffer.length >= PROMPT_UUID_BLOOM_MAX_BYTES)
    ) {
      this.clearPrefixUuidBloom();
      return 'bloom_ceiling';
    }

    this.prefixUuidBloom = bloom;
    this.prefixUuidBloomPath = transcriptPath;
    this.prefixHash = hash;
    this.prefixHashOffset = targetSize;
    this.prefixExpectedSize = targetStats.size;
    this.prefixFileIdentity = { dev: targetStats.dev, ino: targetStats.ino };
    this.prefixExpectedMtimeMs = targetStats.mtimeMs;
    this.rejectedSidecarSignature = undefined;
    if (bloom.count > bloom.buffer.length) {
      await this.resizePrefixUuidBloomFromFileAsync(transcriptPath, targetSize);
      if (!this.prefixUuidBloom) {
        this.clearPrefixUuidBloom();
        return 'bloom_ceiling';
      }
    }
    return 'caught_up';
  }

  private async seedVerifiedPrefixHashAsync(
    transcriptPath: string,
    prefixSize: number,
    expectedSha256: string,
    requireTrailingNewline = false,
  ): Promise<Hash | undefined> {
    if (prefixSize <= 0 || expectedSha256.length !== 64) return undefined;
    const hash = createHash('sha256');
    let bytesHashed = 0;
    let lastByte = -1;
    const stream = fs.createReadStream(transcriptPath, {
      start: 0,
      end: prefixSize - 1,
      highWaterMark: 256 * 1024,
    });
    try {
      for await (const chunk of stream) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if (buffer.length > 0) {
          hash.update(buffer);
          bytesHashed += buffer.length;
          lastByte = buffer[buffer.length - 1]!;
        }
      }
    } catch {
      return undefined;
    } finally {
      stream.destroy();
    }
    if (
      bytesHashed !== prefixSize ||
      (requireTrailingNewline && lastByte !== 0x0a) ||
      hash.copy().digest('hex') !== expectedSha256
    ) {
      return undefined;
    }
    return hash;
  }

  private async resizePrefixUuidBloomFromFileAsync(
    transcriptPath: string,
    targetSize: number,
  ): Promise<void> {
    this.prefixBloomNeedsResize = false;
    if (
      !this.prefixUuidBloom ||
      this.prefixUuidBloomPath !== transcriptPath ||
      targetSize <= 0
    ) {
      return;
    }
    if (this.prefixUuidBloom.buffer.length >= PROMPT_UUID_BLOOM_MAX_BYTES) {
      this.prefixUuidBloom = undefined;
      return;
    }
    const uuids = new Set<string>();
    const stream = fs.createReadStream(transcriptPath, {
      start: 0,
      end: targetSize - 1,
      highWaterMark: 64 * 1024,
      encoding: 'utf8',
    });
    let remainder = '';
    try {
      for await (const chunk of stream) {
        const text = remainder + String(chunk);
        const lines = text.split('\n');
        remainder = lines.pop() ?? '';
        for (const rawLine of lines) {
          const trimmed = rawLine.trim();
          if (trimmed.length === 0) continue;
          const parsed = jsonl.parseLineTolerantWithIntegrity<unknown>(
            trimmed,
            transcriptPath,
          );
          for (const value of parsed.records) {
            if (
              typeof value === 'object' &&
              value !== null &&
              typeof (value as { uuid?: unknown }).uuid === 'string' &&
              (value as { uuid: string }).uuid.length > 0
            ) {
              uuids.add((value as { uuid: string }).uuid);
              if (uuids.size > PROMPT_UUID_BLOOM_MAX_ITEMS) {
                this.prefixUuidBloom = undefined;
                return;
              }
            }
          }
        }
      }
      const trailing = remainder.trim();
      if (trailing.length > 0) {
        const parsed = jsonl.parseLineTolerantWithIntegrity<unknown>(
          trailing,
          transcriptPath,
        );
        for (const value of parsed.records) {
          if (
            typeof value === 'object' &&
            value !== null &&
            typeof (value as { uuid?: unknown }).uuid === 'string' &&
            (value as { uuid: string }).uuid.length > 0
          ) {
            uuids.add((value as { uuid: string }).uuid);
            if (uuids.size > PROMPT_UUID_BLOOM_MAX_ITEMS) {
              this.prefixUuidBloom = undefined;
              return;
            }
          }
        }
      }
    } catch {
      this.prefixUuidBloom = undefined;
      return;
    } finally {
      stream.destroy();
    }
    const nextExpected = Math.max(
      uuids.size,
      this.prefixUuidBloom.buffer.length * 2,
    );
    const resized = createPromptUuidBloom(
      Math.min(nextExpected, PROMPT_UUID_BLOOM_MAX_ITEMS),
    );
    if (!resized) {
      this.prefixUuidBloom = undefined;
      return;
    }
    for (const uuid of uuids) {
      addPromptUuidToBloom(resized, uuid);
    }
    this.prefixUuidBloom = resized;
  }

  private preparePrefixStateBeforeWrite(
    record: ChatRecord,
    legacyConversationFile: string | undefined,
  ): Promise<void> | undefined {
    const transcriptPath = this.resolvePromptTimeTranscriptPath(
      legacyConversationFile,
    );
    if (!transcriptPath) {
      this.clearPrefixUuidBloom();
      return undefined;
    }
    let stats: fs.Stats | undefined;
    try {
      stats = fs.existsSync(transcriptPath)
        ? fs.statSync(transcriptPath)
        : undefined;
    } catch {
      this.clearPrefixUuidBloom();
      return undefined;
    }
    if (this.prefixUuidBloomPath !== undefined) {
      if (
        this.prefixUuidBloomPath !== transcriptPath ||
        !this.matchesExpectedPrefixFile(stats)
      ) {
        this.clearPrefixUuidBloom();
      } else if (this.prefixUuidBloom && this.prefixHash) {
        return undefined;
      }
    }
    const currentSize = stats?.size ?? 0;
    if (currentSize === 0) {
      if (record.parentUuid === null && this.lastPersistedRecordUuid === null) {
        this.prefixUuidBloom = createPromptUuidBloom(1024);
        this.prefixUuidBloomPath = transcriptPath;
        this.prefixHash = createHash('sha256');
        this.prefixHashOffset = 0;
        this.prefixExpectedSize = 0;
        this.prefixFileIdentity = stats
          ? { dev: stats.dev, ino: stats.ino }
          : undefined;
        this.prefixExpectedMtimeMs = stats?.mtimeMs;
        this.prefixBloomNeedsResize = false;
      } else {
        this.clearPrefixUuidBloom();
      }
      return undefined;
    }
    const sidecarPath = sessionPromptTimeSidecarPath(
      path.dirname(transcriptPath),
      path.basename(transcriptPath, '.jsonl'),
    );
    let sidecarStats: fs.Stats | undefined;
    try {
      sidecarStats = fs.existsSync(sidecarPath)
        ? fs.statSync(sidecarPath)
        : undefined;
    } catch {
      sidecarStats = undefined;
    }
    if (!stats || !sidecarStats) {
      this.clearPrefixUuidBloom();
      return undefined;
    }
    const sidecarSignature = `${sidecarPath}:${sidecarStats.dev}:${sidecarStats.ino}:${sidecarStats.size}:${sidecarStats.mtimeMs}`;
    if (this.rejectedSidecarSignature === sidecarSignature) {
      return undefined;
    }
    // Existing non-empty transcript with a persisted sidecar (e.g. resumed
    // session or after reader self-healing): carry forward the sidecar's bloom
    // and verified prefix hash only when it matches the exact pre-append file.
    //
    // 日本語
    // 再開したセッションや読み取り側の自己修復の後など、空でない会話記録と永続化済みの補助ファイルがある場合は、
    // 補助ファイルのブルームフィルターと検証済みの接頭ハッシュを引き継げます。
    // 追記直前のファイルに完全に一致する場合だけ引き継ぎます。
    return this.adoptSidecarPrefixStateAsync(
      transcriptPath,
      sidecarPath,
      stats,
      sidecarSignature,
    );
  }

  private async adoptSidecarPrefixStateAsync(
    transcriptPath: string,
    sidecarPath: string,
    stats: fs.Stats,
    sidecarSignature: string,
  ): Promise<void> {
    try {
      const sidecar = await readSessionPromptTimeSidecarAsync(sidecarPath);
      if (
        !sidecar ||
        sidecar.managed ||
        !sidecar.prefixSha256 ||
        !sidecar.prefixUuidBloom ||
        sidecar.fileIdentity.dev !== stats.dev ||
        sidecar.fileIdentity.ino !== stats.ino ||
        sidecar.snapshotSize !== stats.size ||
        sidecar.lastUpdated !== new Date(stats.mtimeMs).toISOString()
      ) {
        this.clearPrefixUuidBloom();
        this.rejectedSidecarSignature = sidecarSignature;
        return;
      }
      const decodedBloom = decodePromptUuidBloom(sidecar.prefixUuidBloom);
      if (!decodedBloom) {
        this.clearPrefixUuidBloom();
        this.rejectedSidecarSignature = sidecarSignature;
        return;
      }
      const hash = await this.seedVerifiedPrefixHashAsync(
        transcriptPath,
        stats.size,
        sidecar.prefixSha256,
      );
      if (!hash) {
        this.clearPrefixUuidBloom();
        this.rejectedSidecarSignature = sidecarSignature;
        return;
      }
      this.prefixUuidBloom = decodedBloom;
      this.prefixUuidBloomPath = transcriptPath;
      this.prefixHash = hash;
      this.prefixHashOffset = stats.size;
      this.prefixExpectedSize = stats.size;
      this.prefixFileIdentity = { dev: stats.dev, ino: stats.ino };
      this.prefixExpectedMtimeMs = stats.mtimeMs;
      this.rejectedSidecarSignature = undefined;
      this.prefixBloomNeedsResize =
        decodedBloom.count >= decodedBloom.buffer.length;
    } catch {
      this.clearPrefixUuidBloom();
      this.rejectedSidecarSignature = sidecarSignature;
    }
  }

  private async advancePrefixHashToAsync(
    transcriptPath: string,
    targetSize: number,
  ): Promise<string | undefined> {
    if (
      !this.prefixHash ||
      this.prefixUuidBloomPath !== transcriptPath ||
      targetSize < this.prefixHashOffset
    ) {
      this.clearPrefixUuidBloom();
      return undefined;
    }
    if (targetSize > this.prefixHashOffset) {
      const expectedLength = targetSize - this.prefixHashOffset;
      let bytesHashed = 0;
      const stream = fs.createReadStream(transcriptPath, {
        start: this.prefixHashOffset,
        end: targetSize - 1,
        highWaterMark: 256 * 1024,
      });
      try {
        for await (const chunk of stream) {
          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          if (buffer.length > 0) {
            this.prefixHash.update(buffer);
            bytesHashed += buffer.length;
          }
        }
      } catch {
        this.clearPrefixUuidBloom();
        return undefined;
      } finally {
        stream.destroy();
      }
      if (bytesHashed !== expectedLength) {
        this.clearPrefixUuidBloom();
        return undefined;
      }
      this.prefixHashOffset = targetSize;
    }
    return this.prefixHash.copy().digest('hex');
  }

  private recordUuidForPrefixBloom(record: ChatRecord): void {
    // Rewind records are append-only: every earlier physical record remains in
    // the file and in the filter, so keep the bloom + hash across rewind and
    // record the rewind record's own UUID as well.
    //
    // 日本語
    // 巻き戻しも記録を追記する操作です。それより前の実際の記録は全てファイルとフィルターに残るので、
    // 巻き戻しをまたいでブルームフィルターとハッシュを保持し、
    // 巻き戻しを記録する項目自身の UUID も追加します。
    if (!this.prefixUuidBloom || this.prefixUuidBloomPath === undefined) return;
    let postStats: fs.Stats;
    try {
      postStats = fs.statSync(this.prefixUuidBloomPath);
    } catch {
      this.clearPrefixUuidBloom();
      return;
    }
    if (
      typeof postStats?.size !== 'number' ||
      postStats.size <= this.prefixExpectedSize ||
      (this.prefixFileIdentity !== undefined &&
        (postStats.dev !== this.prefixFileIdentity.dev ||
          postStats.ino !== this.prefixFileIdentity.ino))
    ) {
      this.clearPrefixUuidBloom();
      return;
    }
    this.prefixExpectedSize = postStats.size;
    this.prefixFileIdentity = { dev: postStats.dev, ino: postStats.ino };
    this.prefixExpectedMtimeMs = postStats.mtimeMs;
    addPromptUuidToBloom(this.prefixUuidBloom, record.uuid);
    if (this.prefixUuidBloom.count > this.prefixUuidBloom.buffer.length) {
      this.prefixBloomNeedsResize = true;
    }
  }

  private async updatePromptTimeSidecar(
    record: ChatRecord,
    promptTime: string | undefined,
    legacyConversationFile: string | undefined,
    updateActiveTail: boolean,
  ): Promise<void> {
    try {
      const transcriptPath = this.resolvePromptTimeTranscriptPath(
        legacyConversationFile,
      );
      if (!transcriptPath) return;
      const sidecarPath = sessionPromptTimeSidecarPath(
        path.dirname(transcriptPath),
        path.basename(transcriptPath, '.jsonl'),
      );
      if (record.subtype === 'rewind') {
        removeSessionPromptTimeSidecar(sidecarPath);
        return;
      }
      if (
        promptTime === undefined ||
        !updateActiveTail ||
        this.managedSink ||
        typeof record.cwd !== 'string' ||
        record.cwd.length === 0
      ) {
        return;
      }
      const stats = fs.statSync(transcriptPath);
      if (
        this.prefixUuidBloomPath === transcriptPath &&
        !this.matchesExpectedPrefixFile(stats)
      ) {
        this.clearPrefixUuidBloom();
      }
      if (
        this.prefixBloomNeedsResize &&
        this.prefixUuidBloom &&
        this.prefixUuidBloomPath === transcriptPath
      ) {
        await this.resizePrefixUuidBloomFromFileAsync(
          transcriptPath,
          stats.size,
        );
      }
      let prefixSha256 =
        stats.size > 0 &&
        this.prefixHash &&
        this.prefixUuidBloomPath === transcriptPath
          ? await this.advancePrefixHashToAsync(transcriptPath, stats.size)
          : undefined;
      let prefixUuidBloom =
        prefixSha256 !== undefined &&
        this.prefixUuidBloom &&
        this.prefixUuidBloomPath === transcriptPath
          ? encodePromptUuidBloom(this.prefixUuidBloom)
          : undefined;
      let firstRecordOwner = {
        sessionId: record.sessionId,
        cwd: record.cwd,
      };
      // Catch up from (or preserve) a verified reader-healed sidecar carrying
      // valid prefix state when this writer does not hold prefix state (e.g. a
      // mid-turn list read healed at S0 and assistant output grew the file
      // before this prompt), avoiding repeated full-prefix re-hashing or
      // clobbering tail-extension state with a prefix-less checkpoint.
      //
      // 日本語
      // 書き込み処理にファイルの先頭部分の検証情報がない場合は、
      // 読み取り側が修復し、先頭部分の有効な状態を保持する補助ファイルから同期します。
      // たとえばターンの途中に一覧を読み、S0 時点の状態を修復した後、今回のプロンプトまでにアシスタントの出力がファイルを伸ばした場合です。
      // 先頭部分全体を何度もハッシュ化したり、
      // 先頭情報のないチェックポイントで末尾を追加するための状態を上書きしたりせずに済みます。
      if (prefixSha256 === undefined) {
        const existing = await readSessionPromptTimeSidecarAsync(sidecarPath);
        if (
          existing &&
          !existing.managed &&
          existing.prefixSha256 &&
          existing.prefixUuidBloom &&
          stats.ino !== 0 &&
          existing.fileIdentity.dev === stats.dev &&
          existing.fileIdentity.ino === stats.ino &&
          existing.firstRecordOwner.sessionId === record.sessionId &&
          existing.snapshotSize < stats.size
        ) {
          const catchUp = await this.catchUpPrefixStateFromSidecarAsync(
            transcriptPath,
            {
              snapshotSize: existing.snapshotSize,
              prefixSha256: existing.prefixSha256,
              prefixUuidBloom: existing.prefixUuidBloom,
            },
            stats,
          );
          if (
            catchUp === 'caught_up' &&
            this.prefixHash &&
            this.prefixUuidBloom
          ) {
            prefixSha256 = this.prefixHash.copy().digest('hex');
            prefixUuidBloom = encodePromptUuidBloom(this.prefixUuidBloom);
            firstRecordOwner = existing.firstRecordOwner;
          } else if (catchUp === 'verified_prefix_only') {
            return;
          }
        }
      }
      if (
        !writeSessionPromptTimeSidecar(sidecarPath, {
          fileIdentity: { dev: stats.dev, ino: stats.ino },
          snapshotSize: stats.size,
          lastUpdated: new Date(stats.mtimeMs).toISOString(),
          lastUserPromptAt: promptTime,
          leafUuid: record.uuid,
          firstRecordOwner,
          ...(prefixSha256 !== undefined ? { prefixSha256 } : {}),
          ...(prefixUuidBloom !== undefined ? { prefixUuidBloom } : {}),
        })
      ) {
        debugLogger.debug(
          `prompt-time sidecar write skipped session=${record.sessionId} path=${sidecarPath}`,
        );
      }
    } catch {
      // Best-effort: a missing sidecar must never fail transcript recording.
      //
      // 日本語
      // 補助ファイルがなくても、会話記録の書き込みは続けます。
    }
  }

  /**
   * Keeps the session list label independent of the transcript's head. A
   * transcript can be rebuilt without its first records (the writer recreates
   * a missing file on the next append), and the list otherwise degrades to a
   * bare session id. Managed logs own their metadata and are skipped.
   *
   * 日本語
   * セッション一覧の表示名を、会話記録の先頭から独立して保持します。会話記録がなくなると、次に追記する際に書き込み処理が作り直すので、最初の記録が入っていない場合があります。その場合でも、一覧をセッション ID だけの表示に戻さずに済みます。Managed のログは独自のメタデータを持つので対象外です。
   */
  private persistListTitle(
    displayName: string,
    source: 'manual' | 'auto' | 'prompt',
    legacyConversationFile?: string,
  ): void {
    if (this.managedSink) return;
    try {
      writeSessionTitleSidecar(
        this.titleSidecarPath(legacyConversationFile),
        displayName,
        source,
      );
    } catch {
      // Best-effort: a missing sidecar must never fail a rename.
      //
      // 日本語
      // 補助ファイルがなくても、名前の変更は続けます。
    }
  }

  private preparePromptTitleProjection(
    record: ChatRecord,
    legacyConversationFile?: string,
  ): StrictRecordAppendOptions['afterWrite'] {
    // The projected restore carries no record stream, so a later prompt
    // cannot stand in for the original prompt when the transcript loses its head.
    //
    // 日本語
    // 整形済みの復元データは記録のストリームを持たないので、
    // 会話記録の先頭を失っていても、後から届くプロンプトを元の最初のプロンプトの代わりにはできません。
    if (this.managedSink || this.firstPromptUnknown) return undefined;
    const text = firstPromptLabelText(record);
    if (!text) return undefined;
    const project = (filePath?: string) => {
      const sidecarPath = this.titleSidecarPath(filePath);
      // An earlier prompt or an explicit title always wins.
      //
      // 日本語
      // 以前のプロンプトから決まった表示名か、明示的なタイトルを常に優先します。
      if (readSessionTitleSidecar(sidecarPath)) return;
      writeSessionTitleSidecar(
        sidecarPath,
        truncateTitleForList(text),
        'prompt',
      );
    };
    try {
      // An already published title requires no lock or write.
      //
      // 日本語
      // タイトルがすでに公開済みなら、ロック取得も書き込みも不要です。
      if (
        readSessionTitleSidecar(this.titleSidecarPath(legacyConversationFile))
      ) {
        return undefined;
      }
      if (this.pendingPromptTitleProjections === 0) {
        if (!legacyConversationFile) {
          project(); // The active writer already owns the long-lived lease.（稼働中の書き込み処理が、すでに長期間のリースを保持しています。）
          return undefined;
        }
        const generation = this.legacyArchiveGeneration?.value;
        const published = withSessionArchiveWriteLockSync(
          legacyConversationFile,
          () => {
            assertSessionArchiveGeneration(legacyConversationFile, generation);
            if (!fs.existsSync(legacyConversationFile)) return false;
            project(legacyConversationFile);
            return true;
          },
        );
        if (published) return undefined;
      }
    } catch {
      // A busy or unwritable sidecar must never drop a transcript record.
      //
      // 日本語
      // 補助ファイルが使用中でも書き込めなくても、会話の記録は破棄しません。
    }
    // The queued append retries under the same lock. A later prompt cannot
    // bypass a deferred one and take the label first.
    //
    // 日本語
    // キューの追記処理が同じロックの下で再試行します。
    // 後から届いたプロンプトは保留中のものを追い越して表示名を取れません。
    this.pendingPromptTitleProjections++;
    return (filePath) => {
      try {
        project(filePath);
      } catch {
        // Best effort: the transcript is still authoritative.
        //
        // 日本語
        // 補助ファイルへの書き込みが失敗しても、正式な情報は会話記録にあります。
      } finally {
        this.pendingPromptTitleProjections--;
      }
    };
  }

  /**
   * Restores the list label from a resolved transcript on resume. Without
   * this, sessions created before the sidecar existed (or before the current
   * writer attached) would only gain one on their next prompt, which a resumed
   * session never gets because the first prompt is already in its history.
   *
   * 日本語
   * 再開時に、解決済みの会話記録から一覧で使う表示名を復元します。これがなければ、補助ファイルの導入前や現在の書き込み処理の取り付け前に作ったセッションは、次の最初のプロンプトまで補助ファイルを作りません。再開したセッションの履歴には最初のプロンプトがすでにあるので、その機会は訪れません。
   */
  private seedTitleSidecar(promptDisplayText?: string): void {
    if (this.managedSink || (!this.currentCustomTitle && !promptDisplayText)) {
      return;
    }
    try {
      if (this.writerLeaseRequired) {
        this.seedTitleSidecarWhileOwned(promptDisplayText);
        return;
      }
      const { filePath, value } = this.captureLegacyArchiveGeneration();
      if (!fs.existsSync(filePath)) return;
      const seed = () => {
        assertSessionArchiveGeneration(filePath, value);
        if (fs.existsSync(filePath)) {
          this.seedTitleSidecarWhileOwned(promptDisplayText, filePath);
        }
      };
      try {
        withSessionArchiveWriteLockSync(filePath, seed);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ELOCKED') throw error;
        // Do not let the next prompt take the label before this resume seed.
        //
        // 日本語
        // 次のプロンプトが、再開時の初期値より先に表示名を決めないようにします。
        this.pendingPromptTitleProjections++;
        this.operationTail = this.operationTail.then(async () => {
          try {
            const lock = await acquireSessionArchiveWriteLock(filePath, {
              retryContention: true,
            });
            try {
              lock.assertHeld();
              seed();
            } finally {
              await lock.release();
            }
          } catch {
            // A failed seed does not break the resumed recorder.
            //
            // 日本語
            // 初期値の保存に失敗しても、再開した記録処理を続けます。
          } finally {
            this.pendingPromptTitleProjections--;
          }
        });
      }
    } catch {
      // Best-effort: a missing sidecar is a label gap, not a resume failure.
      //
      // 日本語
      // 補助ファイルがなければ表示名の情報が不足するだけで、再開は続けます。
    }
  }

  private seedTitleSidecarWhileOwned(
    promptDisplayText?: string,
    legacyConversationFile?: string,
  ): void {
    const sidecarPath = this.titleSidecarPath(legacyConversationFile);
    const existing = readSessionTitleSidecar(sidecarPath);
    const customTitle = this.currentCustomTitle?.trim();
    if (customTitle) {
      const source = this.currentTitleSource ?? 'manual';
      if (existing?.source === source && existing.displayName === customTitle) {
        return;
      }
      writeSessionTitleSidecar(sidecarPath, customTitle, source);
      return;
    }
    // An explicit name already on disk outranks a prompt-derived guess.
    //
    // 日本語
    // ディスクに明示的な名前がすでにあれば、プロンプトからの推定より優先します。
    if (existing && existing.source !== 'prompt') return;
    const prompt = promptDisplayText?.trim();
    if (!prompt) return;
    const label = truncateTitleForList(prompt);
    if (existing?.source === 'prompt' && existing.displayName === label) {
      return;
    }
    writeSessionTitleSidecar(sidecarPath, label, 'prompt');
  }

  private restoreSessionState(
    sessionData?: {
      conversation: { messages: ChatRecord[] };
      lastCompletedUuid: string | null;
    },
    persistedTitleInfo?: { title?: string; source?: TitleSource },
  ): void {
    this.lastRecordUuid = sessionData?.lastCompletedUuid ?? null;
    this.lastPersistedRecordUuid = this.lastRecordUuid;
    this.resetExternalRecordIndex();
    this.currentCustomTitle = undefined;
    this.currentTitleSource = undefined;
    this.currentParentSessionId = undefined;
    this.currentSourceType = undefined;
    this.currentSourceId = undefined;
    this.currentSessionModel = undefined;
    this.currentSessionApprovalMode = undefined;
    this.currentSessionWorkflowMode = undefined;
    this.activeBranchRecords = [];
    this.activeBranchBaseUuid = null;
    this.advanceBranch();
    this.pendingBranchToolCalls = [];
    this.userDisplayTextsForTitle.length = 0;
    this.modPromptKeysForTitle.clear();
    this.firstPromptUnknown = false;
    if (!sessionData) {
      this.prefixUuidBloom = createPromptUuidBloom(1024);
      this.prefixUuidBloomPath = undefined;
      return;
    }
    this.clearPrefixUuidBloom();
    this.rebuildTurnBoundaries(sessionData.conversation.messages);
    // Tracked separately from `userDisplayTextsForTitle`: that buffer keeps
    // only the newest 20 prompts, so its head is not the session's first turn.
    //
    // 日本語
    // userDisplayTextsForTitle とは別に追跡します。
    // そちらは新しい 20 件のプロンプトだけを保持し、先頭がセッションの最初のターンとは限りません。
    let firstPromptText: string | undefined;
    for (const record of sessionData.conversation.messages) {
      if (record.type === 'user' && record.subtype === undefined) {
        this.trackTitleText(record);
        if (firstPromptText === undefined) {
          firstPromptText = firstPromptLabelText(record);
        }
      }
      if (record.type !== 'system') continue;
      if (record.subtype === 'custom_title') {
        const payload = record.systemPayload as
          | CustomTitleRecordPayload
          | undefined;
        this.currentCustomTitle = payload?.customTitle;
        this.currentTitleSource = payload?.titleSource;
      } else if (record.subtype === 'parent_session') {
        this.currentParentSessionId = (
          record.systemPayload as ParentSessionRecordPayload | undefined
        )?.parentSessionId;
      } else if (record.subtype === 'session_source') {
        const payload = record.systemPayload as
          | SessionSourceRecordPayload
          | undefined;
        this.currentSourceType = payload?.sourceType;
        this.currentSourceId = payload?.sourceId;
      } else if (record.subtype === 'session_model') {
        if (isValidSessionModelPayload(record.systemPayload)) {
          this.currentSessionModel = normalizeSessionModelPayload(
            record.systemPayload,
          );
        }
      } else if (record.subtype === 'session_workflow_mode') {
        if (isValidSessionWorkflowModePayload(record.systemPayload)) {
          this.currentSessionWorkflowMode = record.systemPayload.enabled;
        }
      } else if (record.subtype === 'session_approval_mode') {
        if (isValidSessionApprovalModePayload(record.systemPayload)) {
          this.currentSessionApprovalMode = normalizeSessionApprovalModePayload(
            record.systemPayload,
          );
        }
      }
    }
    if (persistedTitleInfo !== undefined) {
      this.currentCustomTitle = persistedTitleInfo.title;
      this.currentTitleSource = persistedTitleInfo.source;
    }
    if (this.currentCustomTitle) {
      this.bytesSinceTitleAnchor = METADATA_REANCHOR_BYTES;
    }
    if (this.currentSourceType) {
      this.bytesSinceSourceAnchor = METADATA_REANCHOR_BYTES;
    }
    this.seedTitleSidecar(firstPromptText);
  }

  private trackTitleText(record: ChatRecord): void {
    this.userDisplayTextsForTitle.push(titleText(record));
    if (this.userDisplayTextsForTitle.length > MAX_TITLE_USER_DISPLAY_TEXTS) {
      this.userDisplayTextsForTitle.shift();
    }
    // A prompt sent as the person's words reads as theirs to the model too,
    // and its bare text would also match a prompt the person typed alike.
    //
    // 日本語
    // ユーザー自身の発言として送ったプロンプトは、モデルにもユーザー本人の言葉として見えます。
    // 本文は、同じ内容をユーザーが直接入力した場合とも一致します。
    const key =
      record.provenance === 'mod_prompt' &&
      !(record.systemPayload as UserPromptRecordPayload | undefined)?.asUser
        ? modPromptTitleKey(record.message?.parts ?? [])
        : undefined;
    if (key?.trim()) {
      // A key submitted again is the newest, so it is evicted last.
      //
      // 日本語
      // 再度送ったキーは最も新しいキーとして扱い、削除する順では最後になります。
      this.modPromptKeysForTitle.delete(key);
      this.modPromptKeysForTitle.add(key);
      // Only recent messages reach a title.
      //
      // 日本語
      // タイトルの生成に使うのは最近のメッセージだけです。
      if (this.modPromptKeysForTitle.size > MAX_TITLE_USER_DISPLAY_TEXTS) {
        const [oldest] = this.modPromptKeysForTitle;
        this.modPromptKeysForTitle.delete(oldest!);
      }
    }
  }

  private restoreProjectedState(state: ChatRecordingRestoreState): void {
    // A projection only exists for a transcript that is already on disk, so
    // the first prompt (if any) predates this recorder. No record stream is
    // carried here, so the seed cannot recover it.
    //
    // 日本語
    // 整形済みの再開データがあるのは、会話記録がすでにディスクにある場合だけなので、
    // 最初のプロンプトがあれば、この記録処理より前のものです。
    // この経路では記録のストリームを受け取らず、初期値を復元できません。
    this.firstPromptUnknown = true;
    this.clearPrefixUuidBloom();
    this.lastRecordUuid = state.lastCompletedUuid;
    this.lastPersistedRecordUuid = state.lastCompletedUuid;
    this.resetExternalRecordIndex();
    this.activeBranchBaseUuid = state.lastCompletedUuid;
    this.turnParentUuids = [...state.turnParentUuids];
    this.turnPromptIds = state.turnPromptIds
      ? [...state.turnPromptIds]
      : Array.from(state.turnParentUuids, () => undefined);
    this.turnDaemonPromptIds = state.turnDaemonPromptIds
      ? [...state.turnDaemonPromptIds]
      : Array.from(state.turnParentUuids, () => undefined);
    this.currentCustomTitle = state.customTitle;
    this.currentTitleSource = state.titleSource;
    this.currentParentSessionId = state.parentSessionId;
    this.currentSourceType = state.sourceType;
    this.currentSourceId = state.sourceId;
    this.currentSessionModel = state.sessionModel
      ? normalizeSessionModelPayload(state.sessionModel)
      : undefined;
    this.currentSessionWorkflowMode = isValidSessionWorkflowModePayload(
      state.sessionWorkflowMode,
    )
      ? state.sessionWorkflowMode.enabled
      : undefined;
    this.currentSessionApprovalMode = state.sessionApprovalMode
      ? normalizeSessionApprovalModePayload(state.sessionApprovalMode)
      : undefined;
    if (this.currentCustomTitle) {
      this.bytesSinceTitleAnchor = METADATA_REANCHOR_BYTES;
    }
    if (this.currentSourceType) {
      this.bytesSinceSourceAnchor = METADATA_REANCHOR_BYTES;
    }
    this.seedTitleSidecar();
  }

  activate(
    lease: SessionWriterLease,
    sessionData?: {
      conversation: { messages: ChatRecord[] };
      lastCompletedUuid: string | null;
    },
    persistedTitleInfo?: { title?: string; source?: TitleSource },
    restoreState?: ChatRecordingRestoreState,
  ): void {
    if (
      !this.writerLeaseRequired ||
      this.state !== 'inactive' ||
      lease.sessionId !== this.config.getSessionId()
    ) {
      throw new SessionWriterUnavailableError();
    }
    this.binding = { sessionId: lease.sessionId, lease };
    if (restoreState) {
      this.restoreProjectedState(restoreState);
    } else {
      this.restoreSessionState(sessionData, persistedTitleInfo);
    }
    this.state = 'active';
    this.acceptingWrites = true;
  }

  /**
   * Creates base fields for a ChatRecord.
   *
   * 日本語
   * ChatRecord の基本フィールドを作ります。
   */
  private createBaseRecord(
    type: ChatRecord['type'],
  ): Omit<ChatRecord, 'message' | 'tokens' | 'model' | 'toolCallsMetadata'> {
    const cwd = this.config.getProjectRoot();
    const background = backgroundTurnContext.getStore();
    const backgroundTurn =
      background?.active &&
      background.sessionId === this.getSessionId() &&
      !getCurrentAgentId()
        ? background.turn
        : undefined;
    return {
      ...(backgroundTurn ? { backgroundTurn } : {}),
      uuid: randomUUID(),
      parentUuid: this.lastRecordUuid,
      sessionId: this.getSessionId(),
      timestamp: new Date().toISOString(),
      type,
      provenance:
        type === 'user'
          ? 'real_user'
          : type === 'assistant'
            ? 'assistant_output'
            : type === 'tool_result'
              ? 'tool_result'
              : 'system',
      cwd,
      version: this.config.getCliVersion() || 'unknown',
      gitBranch: this.getCachedGitBranch(cwd),
    };
  }

  private getCachedGitBranch(cwd: string): string | undefined {
    if (!this.cachedGitBranch || this.cachedGitBranch.cwd !== cwd) {
      this.cachedGitBranch = { cwd, branch: getGitBranch(cwd) };
    }
    return this.cachedGitBranch.branch;
  }

  private enterWriteFailure(
    cause: unknown,
    sessionId: string,
    operation = 'append',
  ): Error {
    const failure = cause instanceof Error ? cause : new Error(String(cause));
    this.acceptingWrites = false;
    if (
      !this.integrityFailure &&
      (failure instanceof SessionWriterLostError ||
        failure instanceof SessionTranscriptChangedError ||
        failure instanceof SessionWriterUnavailableError)
    ) {
      this.integrityFailure = failure;
      this.state = 'integrity_failed';
      debugLogger.error(
        `Session writer failure sessionId=${sessionId} operation=${operation} errorKind=${failure.errorKind}`,
      );
    }
    if (!this.writeFailure) {
      this.writeFailure = failure;
      this.lastRecordUuid = this.lastPersistedRecordUuid;
      debugLogger.error('Chat recording failure:', this.writeFailure);
      try {
        const notification = this.onWriteFailure?.({
          sessionId,
          error: this.writeFailure,
        });
        if (notification) {
          void notification.catch((error) => {
            debugLogger.debug(
              'Chat recording failure listener rejected:',
              error,
            );
          });
        }
      } catch (error) {
        debugLogger.debug('Chat recording failure listener threw:', error);
      }
    }
    return this.integrityFailure ?? this.writeFailure;
  }

  private updateActiveBranch(record: ChatRecord): void {
    const currentTail = this.activeBranchRecords.at(-1)?.uuid ?? null;
    if (record.parentUuid !== currentTail) {
      const parentIndex =
        record.parentUuid === null
          ? -1
          : this.activeBranchRecords.findIndex(
              (candidate) => candidate.uuid === record.parentUuid,
            );
      this.activeBranchRecords =
        parentIndex < 0
          ? []
          : this.activeBranchRecords.slice(0, parentIndex + 1);
      if (parentIndex < 0) {
        this.activeBranchBaseUuid = record.parentUuid ?? null;
      }
      this.pendingBranchToolCalls = collectPendingBranchToolCalls(
        this.activeBranchRecords,
      );
    }
    this.activeBranchRecords.push(record);
    updatePendingBranchToolCalls(this.pendingBranchToolCalls, record);
  }

  /**
   * Set for a Managed session: its records go to the authority's record sink
   * instead of straight into the transcript.
   *
   * 日本語
   * Managed セッションに設定します。その記録は会話記録ファイルへ直接書かず、管理主体の記録先へ渡します。
   */
  private managedSink?: ManagedSessionRecordWriter;

  /** The Managed log's size when the recorder last measured its growth. （記録処理が増加量を最後に測ったときの Managed ログのサイズです。） */
  private managedLogSizeSeen = 0;

  /**
   * Routes every record of a Managed session through its authority. Bound
   * before activation, so no record of the session reaches the transcript
   * directly.
   *
   * 日本語
   * Managed セッションの全記録を管理主体経由で書き込みます。セッションを有効にする前に接続するため、直接会話記録へ書く項目はありません。
   */
  bindManagedSink(sink: ManagedSessionRecordWriter): void {
    if (
      !this.writerLeaseRequired ||
      this.state !== 'inactive' ||
      this.managedSink !== undefined
    ) {
      throw new SessionWriterUnavailableError();
    }
    this.managedSink = sink;
    this.managedLogSizeSeen = sink.logSize() ?? 0;
  }

  /**
   * Whether a Managed session must refuse the record. The refusal happens
   * before the record is queued: a failed write would stop the recorder for
   * the rest of the session.
   *
   * 日本語
   * Managed セッションで記録を拒否すべきかどうかです。キューに入れる前に拒否します。書き込みが失敗すると、そのセッションの残りの記録が停止するためです。
   */
  private refusesManagedRecord(record: ChatRecord): boolean {
    return this.managedSink !== undefined && !this.managedSink.canCarry(record);
  }

  private enqueueRecordWrite(
    record: ChatRecord,
    legacyConversationFile?: string,
    updateActiveTail = true,
    afterWrite?: StrictRecordAppendOptions['afterWrite'],
  ): Promise<void> {
    const generation = this.legacyArchiveGeneration?.value;
    const promptTime = userPromptTimestamp(record);
    const changesPromptTime =
      promptTime !== undefined || record.subtype === 'rewind';
    const pendingWrite = this.operationTail.then(async () => {
      if (this.writeFailure) throw this.writeFailure;
      const managedSink = this.managedSink;
      try {
        const lease = this.binding?.lease;
        if (managedSink) {
          // The authority appends through the same lease; writing the record
          // here as well would leave a raw line in the Managed Session log.
          //
          // 日本語
          // 管理主体は同じリースを使って追記します。
          // ここでも記録を書くと、Managed Session のログに形式外の行が残ります。
          this.clearPrefixUuidBloom();
          await managedSink.write(record);
        } else if (lease) {
          const prep = this.preparePrefixStateBeforeWrite(record, undefined);
          if (prep) await prep;
          await lease.appendJsonLine(record);
          this.recordUuidForPrefixBloom(record);
        } else if (!this.writerLeaseRequired && legacyConversationFile) {
          const lock = await acquireSessionArchiveWriteLock(
            legacyConversationFile,
            { retryContention: true },
          );
          try {
            lock.assertHeld();
            assertSessionArchiveGeneration(legacyConversationFile, generation);
            const prep = this.preparePrefixStateBeforeWrite(
              record,
              legacyConversationFile,
            );
            if (prep) await prep;
            if (this.cachedConversationFile !== legacyConversationFile) {
              this.createConversationFile(legacyConversationFile);
              this.cacheConversationFile(legacyConversationFile);
            }
            await jsonl.writeLine(legacyConversationFile, record);
            lock.assertHeld();
            this.recordUuidForPrefixBloom(record);
            if (changesPromptTime) {
              await this.updatePromptTimeSidecar(
                record,
                promptTime,
                legacyConversationFile,
                updateActiveTail,
              );
              lock.assertHeld();
            }
            afterWrite?.(legacyConversationFile);
          } finally {
            await lock.release();
          }
        } else {
          throw new SessionWriterUnavailableError();
        }
        if (managedSink || lease) {
          if (changesPromptTime) {
            await this.updatePromptTimeSidecar(
              record,
              promptTime,
              undefined,
              updateActiveTail,
            );
          }
          afterWrite?.();
        }
        if (updateActiveTail) {
          this.lastPersistedRecordUuid = record.uuid;
        }
      } catch (error) {
        throw this.enterWriteFailure(error, record.sessionId);
      }
      if (changesPromptTime) {
        this.notifyLastUserPromptRecorded(promptTime, record.sessionId);
      }
      if (managedSink) await this.anchorManagedMetadata(managedSink);
    });
    this.operationTail = pendingWrite.then(
      () => undefined,
      () => undefined,
    );
    return pendingWrite;
  }

  /**
   * Fire-and-forget: queues a JSONL write on the internal operation tail.
   * A failed write permanently degrades this recorder; already-queued
   * descendants are skipped and later fire-and-forget calls become no-ops.
   *
   * 日本語
   * 完了を待たず、内部の処理順に従って JSONL の書き込みをキューへ入れます。書き込みに失敗するとこの記録処理は以降も機能が制限され、キューにある後続項目は飛ばし、その後の非同期の書き込み要求も実行しません。
   */
  private appendRecord(
    record: ChatRecord,
    options?: StrictRecordAppendOptions,
  ): void {
    if (this.writeFailure || !this.acceptingWrites || this.state !== 'active')
      return;
    if (this.refusesManagedRecord(record)) {
      debugLogger.warn(
        `Managed session ${record.sessionId} dropped a ${record.type} record${
          record.subtype ? ` with subtype ${record.subtype}` : ''
        } that its log cannot carry`,
      );
      return;
    }
    if (this.topologyFence) {
      this.topologyFence.buffered.push({ record, options });
      return;
    }
    const legacyConversationFile = this.writerLeaseRequired
      ? undefined
      : this.ensureConversationFile();
    const updateActiveTail = options?.updateActiveTail !== false;
    if (updateActiveTail) {
      this.lastRecordUuid = record.uuid;
      this.updateActiveBranch(record);
    }
    this.enqueueRecordWrite(
      record,
      legacyConversationFile,
      updateActiveTail,
      options?.projectPromptTitle
        ? this.preparePromptTitleProjection(record, legacyConversationFile)
        : options?.afterWrite,
    );
    this.updateMetadataAnchorTracking(record);
  }

  private async appendRecordStrict(
    record: ChatRecord,
    options?: StrictRecordAppendOptions,
  ): Promise<void> {
    if (this.writeFailure) throw this.writeFailure;
    if (!this.acceptingWrites || this.state !== 'active')
      throw new SessionWriterUnavailableError();
    if (
      options?.expectedBranchGeneration !== undefined &&
      this.branchGeneration !== options.expectedBranchGeneration
    )
      throw new Error(
        'Cannot save view state during a transcript branch change',
      );
    if (this.refusesManagedRecord(record)) {
      throw new ManagedSessionRecordRefusedError(record);
    }
    if (this.topologyFence) {
      await new Promise<void>((resolve, reject) => {
        this.topologyFence!.buffered.push({
          record,
          options,
          resolve,
          reject,
        });
      });
      return;
    }

    const updateActiveTail = options?.updateActiveTail !== false;
    const legacyConversationFile = this.writerLeaseRequired
      ? undefined
      : this.ensureConversationFile();
    if (updateActiveTail) {
      this.lastRecordUuid = record.uuid;
      this.updateActiveBranch(record);
    }
    const pendingWrite = this.enqueueRecordWrite(
      record,
      legacyConversationFile,
      updateActiveTail,
      options?.afterWrite,
    );
    // Keep anchor accounting in logical queue order, matching appendRecord.
    // Once accepted, a failed write permanently stops this recorder, so no
    // rollback of this bookkeeping is needed on rejection.
    //
    // 日本語
    // appendRecord に合わせ、論理上のキューの順番で、末尾に再記録する位置の集計を更新します。
    // 受け付けた書き込みが失敗するとこの記録処理は以降も停止するため、
    // 拒否時にこの集計を巻き戻す必要はありません。
    this.updateMetadataAnchorTracking(record);

    await pendingWrite;
  }

  private releaseTopologyFence(fence: TranscriptTopologyFence): void {
    if (this.topologyFence !== fence) return;
    this.topologyFence = undefined;
    for (const intent of fence.buffered) {
      if (this.isDeletedTelemetry(intent.record)) {
        intent.resolve?.();
        continue;
      }
      // Side artifacts keep updateActiveTail=false, but still move behind the
      // reserved checkpoint so they cannot become siblings of the completed
      // turn and invalidate the active transcript topology.
      //
      // 日本語
      // 補助的な成果物は updateActiveTail=false のままでも、予約したチェックポイントの後ろへ移します。
      // 完了したターンと同じ親にぶら下がると、
      // 現行の会話記録の構造が壊れるためです。
      intent.record.parentUuid = this.lastRecordUuid;
      if (intent.resolve && intent.reject) {
        void this.appendRecordStrict(intent.record, intent.options).then(
          intent.resolve,
          intent.reject,
        );
      } else {
        this.appendRecord(intent.record, intent.options);
      }
    }
  }

  /**
   * Keep title and source metadata inside the reader's tail window by
   * counting bytes accepted since each metadata record and re-anchoring
   * independently before either can drift beyond that window.
   *
   * Each metadata subtype resets only its own counter. Otherwise, active or
   * pending metadata accumulates the serialized record size and is re-appended
   * to EOF once its threshold is reached.
   *
   * Size estimate uses `JSON.stringify` for parity with the actual
   * write path (`jsonl.writeLine` serializes the same way). It's an
   * extra serialize per record, but appendRecord is already gated by
   * an async I/O write whose cost dominates by orders of magnitude.
   *
   * Byte count uses `Buffer.byteLength(..., 'utf8')`, not `String.length`:
   * `String.length` counts UTF-16 code units, but `jsonl.writeLine`
   * emits UTF-8 — multi-byte characters (CJK, emoji) are 2–3× larger
   * on disk than `.length` reports, and undercounting would let the
   * actual on-disk distance from the last anchor blow past the 64KB
   * tail window before the threshold fires.
   *
   * A Managed session only resets its anchor counters here;
   * {@link anchorManagedMetadata} measures its log once each record lands.
   *
   * 日本語
   * タイトルと作成元のメタデータを、読み取り側が末尾から調べる範囲内に保ちます。各メタデータ記録から受け付けたバイト数を数え、範囲を外れる前にそれぞれ末尾へ追記します。
   * 各メタデータの下位種別は、その種別のカウンターだけをリセットします。それ以外の記録では、現在有効か保留中のメタデータのカウンターに、シリアライズしたサイズを加えます。閾値に達したらファイル末尾に再び記録します。
   * 実際の jsonl.writeLine と同じ JSON.stringify でサイズを推定します。記録ごとに一回シリアライズが増えますが、appendRecord はすでに負荷が桁違いに大きい非同期の書き込みを行います。
   * バイト数には Buffer.byteLength(..., 'utf8') を使います。String.length は UTF-16 のコード単位を数えますが、jsonl.writeLine は UTF-8 を出力し、日中韓の文字や絵文字は .length が示す値の 2～3 倍のバイト数になる場合があります。過小に数えると、閾値に達する前に、ディスク上で最後の記録からの距離が末尾 64 KB の範囲を超えます。
   * Managed セッションでは、ここではカウンターのリセットだけを行います。各記録が確定した後に anchorManagedMetadata でログを測ります。
   */
  private updateMetadataAnchorTracking(record: ChatRecord): void {
    const isTitleAnchor =
      record.type === 'system' && record.subtype === 'custom_title';
    const isSourceAnchor =
      record.type === 'system' && record.subtype === 'session_source';
    if (isTitleAnchor) {
      this.bytesSinceTitleAnchor = 0;
      this.hasNonTitleContentSinceTitleAnchor = false;
    }
    if (isSourceAnchor) {
      this.bytesSinceSourceAnchor = 0;
    }
    const trackTitle =
      !isTitleAnchor &&
      (this.currentCustomTitle !== undefined || this.pendingTitleWrites > 0);
    const trackSource =
      !isSourceAnchor &&
      (this.currentSourceType !== undefined || this.pendingSourceWrites > 0);
    if (!trackTitle && !trackSource) return;
    if (this.managedSink) return;
    let serializedRecord: string;
    try {
      serializedRecord = JSON.stringify(record);
    } catch {
      // Anchor bookkeeping must not change the writer's success contract.
      // The real serializer will surface the failure through writeChain.
      //
      // 日本語
      // メタデータを末尾に維持するための集計処理は、書き込みの成功条件を変えてはいけません。
      // 実際のシリアライズで失敗した場合は、writeChain が報告します。
      return;
    }
    const bytes = Buffer.byteLength(serializedRecord, 'utf8') + 1;
    if (trackTitle) {
      this.hasNonTitleContentSinceTitleAnchor = true;
      this.bytesSinceTitleAnchor += bytes;
    }
    if (trackSource) {
      this.bytesSinceSourceAnchor += bytes;
    }
    if (
      this.bytesSinceTitleAnchor >= METADATA_REANCHOR_BYTES &&
      this.pendingTitleWrites === 0
    ) {
      this.reanchorTitle();
    }
    if (
      this.bytesSinceSourceAnchor >= METADATA_REANCHOR_BYTES &&
      this.pendingSourceWrites === 0
    ) {
      this.reanchorSessionSource();
    }
  }

  /**
   * Keeps a Managed session's title and source inside the readers' windows.
   * The readers scan the same windows as on a Legacy transcript, but a
   * record's own size does not tell how far the log moved: the record is
   * committed inside transaction records, its content goes to a resource, and
   * activation renewals append between records. So once a record lands, the
   * growth of the log is counted, and a due anchor is written right behind
   * that record, inside the same queued write: it lands before anything
   * queued later, and a flush waits for it. Growth of records that were queued
   * before an anchor still counts against that anchor, so a re-anchor comes
   * early rather than late.
   *
   * 日本語
   * Managed セッションのタイトルと作成元を、読み取り側が調べる範囲内に保ちます。読み取り側は Legacy の会話記録と同じ範囲を調べますが、記録自身のサイズだけではログの増加量が分かりません。記録はトランザクション用の記録に包んで確定し、内容はリソースに入ります。アクティベーションの更新も記録の合間に追記します。そのため、記録を確定した後にログの増加量を測り、必要なら同じキューの書き込みの中で、その記録の直後にメタデータを追記します。後続のキューの項目より先に確定し、書き出しの待機対象にもなります。メタデータより前にキューに入れた記録による増加量も数えるため、再追記は遅くならず、早めに実行されます。
   */
  private async anchorManagedMetadata(
    sink: ManagedSessionRecordWriter,
  ): Promise<void> {
    this.countManagedLogGrowth(sink);
    const anchors: ChatRecord[] = [];
    if (
      this.currentCustomTitle &&
      this.bytesSinceTitleAnchor >= METADATA_REANCHOR_BYTES &&
      this.pendingTitleWrites === 0
    ) {
      anchors.push(
        this.titleAnchorRecord(
          this.currentCustomTitle,
          this.currentTitleSource,
        ),
      );
    }
    if (
      this.currentSourceType &&
      this.bytesSinceSourceAnchor >= METADATA_REANCHOR_BYTES &&
      this.pendingSourceWrites === 0
    ) {
      anchors.push(
        this.sourceAnchorRecord(this.currentSourceType, this.currentSourceId),
      );
    }
    for (const anchor of anchors) {
      // Its parent is the last record in the log, not the last one queued.
      //
      // 日本語
      // 親はログに書いた最後の記録です。キューに入れた最後の記録とは限りません。
      anchor.parentUuid = this.lastPersistedRecordUuid;
      try {
        await sink.write(anchor);
      } catch (error) {
        // The record before it was committed; only later writes fail.
        //
        // 日本語
        // 直前の記録は確定済みです。失敗するのは後続の書き込みだけです。
        this.enterWriteFailure(error, anchor.sessionId);
        return;
      }
      this.countManagedLogGrowth(sink);
      if (anchor.subtype === 'custom_title') {
        this.bytesSinceTitleAnchor = 0;
      } else {
        this.bytesSinceSourceAnchor = 0;
      }
    }
  }

  private countManagedLogGrowth(sink: ManagedSessionRecordWriter): void {
    const size = sink.logSize();
    if (size === undefined) return;
    const growth = Math.max(0, size - this.managedLogSizeSeen);
    this.managedLogSizeSeen = size;
    if (this.currentCustomTitle !== undefined || this.pendingTitleWrites > 0) {
      this.bytesSinceTitleAnchor += growth;
    }
    if (this.currentSourceType !== undefined || this.pendingSourceWrites > 0) {
      this.bytesSinceSourceAnchor += growth;
    }
  }

  /**
   * Append a fresh `custom_title` record to EOF using the in-memory
   * cached title. Mirrors {@link finalize}'s record shape — invoked
   * mid-session (every 32KB of other writes) so the picker's
   * tail-window scan never has to fall back to
   * scanning the middle of the file.
   *
   * 日本語
   * メモリにキャッシュしたタイトルから新しい custom_title をファイルの末尾に追記します。finalize と同じ記録形式を使い、セッション中には他の書き込みが 32 KB 増えるたびに呼びます。セッション選択画面は末尾からの読み取りで見つけられ、ファイルの途中まで探す必要がありません。
   */
  private reanchorTitle(): void {
    if (
      !this.currentCustomTitle ||
      this.bytesSinceTitleAnchor < METADATA_REANCHOR_BYTES
    ) {
      return;
    }
    this.bytesSinceTitleAnchor = 0;
    try {
      const record = this.titleAnchorRecord(
        this.currentCustomTitle,
        this.currentTitleSource,
      );
      this.appendRecord(record, { updateActiveTail: false });
    } catch (error) {
      // Reset the counter even on failure: otherwise every subsequent
      // appendRecord re-fires reanchorTitle (counter still ≥ threshold)
      // and turns a transient I/O issue into an unbounded retry storm.
      // Skipping a single anchor write is the right tradeoff — finalize()
      // will re-emit one on the next lifecycle event.
      //
      // 日本語
      // 失敗してもカウンターをリセットします。
      // 閾値以上のまま残すと、以降すべての appendRecord が reanchorTitle を呼び、
      // 一時的な入出力の問題で再試行が際限なく続きます。
      // 一回の追記を省いても、次のライフサイクルの切り替えで
      // finalize() が再びメタデータを追記します。
      this.bytesSinceTitleAnchor = 0;
      debugLogger.error('Error re-anchoring custom title:', error);
    }
  }

  private reanchorSessionSource(): void {
    if (
      !this.currentSourceType ||
      this.bytesSinceSourceAnchor < METADATA_REANCHOR_BYTES
    ) {
      return;
    }
    this.bytesSinceSourceAnchor = 0;
    try {
      const record = this.sourceAnchorRecord(
        this.currentSourceType,
        this.currentSourceId,
      );
      this.appendRecord(record, { updateActiveTail: false });
    } catch (error) {
      debugLogger.error('Error re-anchoring session source:', error);
    }
  }

  private titleAnchorRecord(
    title: string,
    source: TitleSource | undefined,
  ): ChatRecord {
    return {
      ...this.createBaseRecord('system'),
      type: 'system',
      subtype: 'custom_title',
      systemPayload: {
        customTitle: title,
        ...(source ? { titleSource: source } : {}),
      },
    };
  }

  private sourceAnchorRecord(
    sourceType: string,
    sourceId: string | undefined,
  ): ChatRecord {
    return {
      ...this.createBaseRecord('system'),
      type: 'system',
      subtype: 'session_source',
      systemPayload: {
        sourceType,
        ...(sourceId !== undefined ? { sourceId } : {}),
      },
    };
  }

  /**
   * Awaits all queued async writes. Call before process exit / session
   * teardown to ensure no records are dropped.
   *
   * 日本語
   * キューに入っている非同期の書き込みすべてを待ちます。プロセスの終了やセッションの片付け前に呼び、記録が失われないようにします。
   */
  async flush(): Promise<void> {
    await this.operationTail;
    if (this.writeFailure) throw this.writeFailure;
  }

  supportsMessageGroupDeletion(): boolean {
    return (
      this.state === 'active' &&
      (this.binding !== undefined || !this.writerLeaseRequired) &&
      this.managedSink === undefined &&
      this.writeFailure === undefined
    );
  }

  private async ensureMessageGroupDeletionLease(): Promise<SessionWriterLease> {
    if (this.binding) return this.binding.lease;
    if (!this.supportsMessageGroupDeletion())
      throw new MessageGroupDeletionError(
        'unsupported',
        'This session storage does not support message deletion',
      );
    const sessionId = this.getSessionId();
    const transcriptPath = this.ensureConversationFile();
    const generation = this.legacyArchiveGeneration?.value;
    const lease = await SessionWriterLease.acquire({
      runtimeBaseDir: this.config.storage.getRuntimeBaseDir(),
      processKind: 'acp',
      sessionId,
      transcriptPath,
      qwenVersion: this.config.getCliVersion(),
    });
    try {
      // Same order as daemon archive: lifetime ownership before the short
      // pathname guard. A stale legacy recorder cannot regain authority by
      // taking a lease for a restored transcript.
      //
      // 日本語
      // デーモンのアーカイブと同じ順序で、短時間のパス名の保護より先に
      // セッション全体の書き込み権を確保します。
      // 復元された会話記録に対し、古い Legacy の記録処理が再び書き込み権を得ることを防ぎます。
      const lock = await acquireSessionArchiveWriteLock(transcriptPath);
      try {
        lock.assertHeld();
        assertSessionArchiveGeneration(transcriptPath, generation);
        await lease.assertOwnedAndUnchanged();
      } finally {
        await lock.release();
      }
    } catch (error) {
      await lease.release();
      if (error instanceof SessionTranscriptChangedError) {
        throw this.enterWriteFailure(error, sessionId, 'lease_promotion');
      }
      throw error;
    }
    this.binding = { sessionId, lease };
    return lease;
  }

  async getMessageGroups(): Promise<MessageGroupsSnapshot> {
    if (!this.supportsMessageGroupDeletion()) {
      throw new MessageGroupDeletionError(
        'unsupported',
        'This session storage does not support message deletion',
      );
    }
    return this.runWithWriteBarrier(async () => {
      const text = this.binding
        ? await this.binding.lease.readTranscript()
        : await fs.promises
            .readFile(this.ensureConversationFile(), 'utf8')
            .catch((error: NodeJS.ErrnoException) => {
              if (error.code === 'ENOENT') return '';
              throw error;
            });
      const records = parseMessageGroupTranscript(text);
      return {
        snapshot: messageGroupsSnapshot(records),
        groups: getTranscriptMessageGroups(records),
      };
    });
  }

  async deleteMessageGroups(
    request: DeleteMessageGroupsRequest,
  ): Promise<DeleteMessageGroupsResult> {
    if (!this.supportsMessageGroupDeletion()) {
      throw new MessageGroupDeletionError(
        'unsupported',
        'This session storage does not support message deletion',
      );
    }
    if (this.topologyFence)
      throw new Error('Transcript topology transaction already active');
    const fence: TranscriptTopologyFence = { buffered: [] };
    this.topologyFence = fence;
    try {
      return await this.runWithWriteBarrier(async () => {
        const lease = await this.ensureMessageGroupDeletionLease();
        const text = await lease.readTranscript();
        const original = parseMessageGroupTranscript(text);
        if (messageGroupsSnapshot(original) !== request.snapshot) {
          throw new MessageGroupDeletionError(
            'conflict',
            'The session history changed; refresh before deleting',
          );
        }
        const { records, result } = deleteTranscriptMessageGroups(
          original,
          request.groupIds,
          {
            ...this.createBaseRecord('system'),
            promptId: `${this.getSessionId()}########${computeInitialTurnFromHistory(original, this.getSessionId())}`,
          },
        );
        const updated = `${records.map((record) => JSON.stringify(record)).join('\n')}\n`;
        await lease.replaceTranscript(
          updated,
          createHash('sha256').update(text).digest('hex'),
        );
        for (const id of [
          ...result.removedApiPromptIds,
          ...result.deletedPromptIds,
        ]) {
          this.deletedTelemetryPromptIds.add(id);
        }
        const retained = new Set(records.map((record) => record.uuid));
        for (const record of original) {
          if (retained.has(record.uuid)) continue;
          for (const part of record.message?.parts ?? []) {
            if (part.functionCall?.id)
              this.deletedTelemetryCallIds.add(part.functionCall.id);
          }
        }
        const active = prepareTranscriptRecords(records)
          .records as ChatRecord[];
        this.rebuildTurnBoundaries(active);
        this.clearPrefixUuidBloom();
        const sidecarPath = this.promptTimeSidecarPath();
        if (sidecarPath) removeSessionPromptTimeSidecar(sidecarPath);
        this.notifyLastUserPromptRecorded(undefined, this.getSessionId());
        this.userDisplayTextsForTitle.length = 0;
        this.modPromptKeysForTitle.clear();
        for (const record of active) {
          if (record.type === 'user' && record.subtype === undefined) {
            this.trackTitleText(record);
          }
        }
        return result;
      });
    } finally {
      this.releaseTopologyFence(fence);
    }
  }

  async readActiveTranscriptChain(): Promise<readonly ChatRecord[]> {
    await this.flush();
    if (this.managedSink) {
      // A Managed log holds wrapper records; the records a reader sees come
      // from its projection, and the active chain is rebuilt from them the
      // same way as from a transcript.
      //
      // 日本語
      // Managed ログは実際の記録を包む項目を保持します。
      // 読み取り側が扱う記録はログを変換した結果から取得し、
      // その記録から、会話記録と同じ方法で現行の連鎖を再構築します。
      return prepareTranscriptRecords(await this.managedSink.project())
        .records as ChatRecord[];
    }
    const sessionId = this.getSessionId();
    const session = await this.config
      .getSessionService()
      .loadSession(sessionId);
    if (!session) {
      throw new Error(
        `Unable to load active transcript for session ${sessionId}`,
      );
    }
    return session.conversation.messages;
  }

  async runWithWriteBarrier<T>(operation: () => Promise<T>): Promise<T> {
    if (this.writeFailure) throw this.writeFailure;
    if (!this.acceptingWrites || this.state !== 'active') {
      throw new SessionWriterUnavailableError();
    }
    const pending = this.operationTail.then(async () => {
      if (this.writeFailure) throw this.writeFailure;
      const lease = this.binding?.lease;
      try {
        if (lease) {
          await lease.assertOwnedAndUnchanged();
        } else if (this.writerLeaseRequired) {
          throw new SessionWriterUnavailableError();
        }
        const result = await operation();
        await lease?.assertOwnedAndUnchanged();
        return result;
      } catch (error) {
        if (
          (this.binding !== undefined || this.writerLeaseRequired) &&
          (error instanceof SessionWriterLostError ||
            error instanceof SessionTranscriptChangedError ||
            error instanceof SessionWriterUnavailableError)
        ) {
          throw this.enterWriteFailure(
            error,
            this.getSessionId(),
            'read_barrier',
          );
        }
        throw error;
      }
    });
    this.operationTail = pending.then(
      () => undefined,
      () => undefined,
    );
    return pending;
  }

  async assertCanStartTurn(): Promise<void> {
    try {
      await this.runWithWriteBarrier(async () => undefined);
    } catch (error) {
      if (this.integrityFailure) throw this.integrityFailure;
      if (this.writeFailure) {
        throw new SessionWriterUnavailableError({ cause: this.writeFailure });
      }
      throw error;
    }
  }

  close(options?: { handoff?: boolean }): Promise<void> {
    if (options?.handoff) {
      this.handoffRequested = true;
    }
    if (this.closePromise) return this.closePromise;
    if (this.state === 'closed') return Promise.resolve();
    this.beginClose(options);
    const pending = this.closeOnce();
    this.closePromise = pending;
    void pending.catch(() => {
      if (
        this.closePromise === pending &&
        this.binding !== undefined &&
        this.state === 'integrity_failed'
      ) {
        this.closePromise = undefined;
      }
    });
    return pending;
  }

  beginClose(options?: { handoff?: boolean }): void {
    if (options?.handoff) {
      this.handoffRequested = true;
    }
    this.autoTitleController?.abort();
    this.acceptingWrites = false;
    if (this.state === 'active') {
      this.state = 'closing';
    }
  }

  private async closeOnce(): Promise<void> {
    let flushFailure: unknown;
    try {
      await this.flush();
    } catch (error) {
      flushFailure = error;
    }
    const managedSink = this.managedSink;
    if (this.handoffRequested && flushFailure !== undefined && !managedSink) {
      // Fail closed: a handoff whose final flush did not durably land must
      // neither seal (the proof would be incomplete) nor release (a successor
      // could take over records that were never persisted). Unlike the
      // release-then-throw normal-close path below, it retains the active lock
      // so write ownership stays unambiguous until an external writer fence
      // recovers it.
      //
      // 日本語
      // 引き継ぎの最後の書き込みを永続化できなかった場合は、安全側に倒して
      // 封印と解放の両方を見送ります。永続化の証明がそろわず、
      // 後継の書き込み処理に永続化していない記録を引き継ぐ可能性があるためです。
      // 後続の通常終了では解放してから例外にしますが、この場合は稼働中のロックを保持します。
      // 外部の処理が書き込み権を無効化して復旧するまで、
      // 書き込みを担当する処理を一意に保ちます。
      this.state = 'integrity_failed';
      throw flushFailure;
    }
    const lease = this.binding?.lease;
    let stopFailure: unknown;
    try {
      if (managedSink) {
        // A Managed log is only ever sealed: releasing would delete the lock
        // and leave the log open to any writer. The seal pins the authority's
        // committed position, which stays exact even after a failed write,
        // because a record without its commit marker is not part of it.
        //
        // Due anchors land first: a close without finalize(), such as a
        // handoff, still leaves the title and source where the session list
        // reads them, however far renewals moved the log since the last one.
        // A failed write does not skip them: an anchor the authority cannot
        // take fails on its own, and the seal below still follows.
        //
        // 日本語
        // Managed ログを閉じる際は封印します。
        // ロックを外して任意の書き込みを受け付ける状態にせず、管理主体が
        // 確定した位置を固定します。コミットのマーカーがない記録は確定した範囲に入らないので、
        // 書き込みに失敗した後も位置は正確です。
        //
        // 必要なメタデータを先に追記します。引き継ぎなどで finalize() を呼ばずに閉じても、
        // タイトルと作成元をセッション一覧が読む範囲に残します。
        // 最後の追記以降にアクティベーションの更新でログがどれだけ伸びても同じです。
        // 書き込みに失敗した場合もこの処理を試します。管理主体がメタデータを受け付けなければ
        // その追記だけが失敗し、後続の封印は行います。
        await this.anchorManagedMetadata(managedSink);
        try {
          // After the last record and before the seal: the authority refuses
          // a record that names a stopped activation.
          //
          // 日本語
          // 最後の記録と封印の間に行います。
          // 停止済みのアクティベーションを指定した記録は、管理主体が拒否するためです。
          await managedSink.stopAdvancing();
        } catch (error) {
          stopFailure = error;
        }
        await lease?.sealForHandoff(managedSink.commitProof());
      } else if (this.handoffRequested) {
        await lease?.sealForHandoff();
      } else {
        await lease?.release();
      }
      this.binding = undefined;
      this.state = 'closed';
    } catch (error) {
      if (
        error instanceof SessionWriterLostError ||
        (lease?.isReleased && !lease.isReleaseDurabilityPending)
      ) {
        this.binding = undefined;
        this.state = 'closed';
      } else {
        this.state = 'integrity_failed';
      }
      throw error;
    }
    if (flushFailure !== undefined) throw flushFailure;
    if (stopFailure !== undefined) throw stopFailure;
  }

  hasWriteOwnership(): boolean {
    return this.binding !== undefined && !this.binding.lease.isReleased;
  }

  /**
   * Pins this recorder to the given session identity so late writes keep
   * targeting that session's transcript even after `Config.startNewSession()`
   * rotates the shared Config to a new session id. Called on the outgoing
   * recorder at rotation time; a lease binding already owns the identity and
   * is never overridden.
   *
   * 日本語
   * この記録処理に指定のセッションの識別情報を固定します。Config.startNewSession() が共有 Config を新しいセッション ID へ切り替えた後でも、遅れて行う書き込みは元のセッションの会話記録を対象にします。切り替え時に、離れる側の記録処理で呼び出します。リースで識別情報をすでに固定していれば、上書きしません。
   */
  pinSessionIdentity(sessionId: string): void {
    if (this.binding === undefined) {
      if (this.pinnedSessionId !== sessionId) {
        this.clearPrefixUuidBloom();
      }
      this.pinnedSessionId = sessionId;
    }
  }

  getTranscriptCursor(): TranscriptCursor {
    return { recordId: this.lastRecordUuid };
  }

  getBranchCheckpointCursor(): BranchCheckpointCursor {
    return {
      recordId: this.lastRecordUuid,
      activeRecordCount: this.activeBranchRecords.length,
      pendingToolCalls: this.pendingBranchToolCalls.map((call) => ({
        ...call,
      })),
    };
  }

  async recordBranchCheckpointTransaction(input: {
    cursor: BranchCheckpointCursor;
    stopReason: string;
  }): Promise<BranchPoint | undefined> {
    if (input.stopReason !== 'end_turn') return undefined;
    if (this.writeFailure) throw this.writeFailure;
    if (this.state !== 'active') throw new SessionWriterUnavailableError();
    if (this.topologyFence) {
      throw new Error('Transcript topology transaction already active');
    }

    const fence: TranscriptTopologyFence = { buffered: [] };
    this.topologyFence = fence;
    try {
      await this.flush();
      const endInclusiveRecordUuid = this.lastRecordUuid;
      if (endInclusiveRecordUuid === null) return undefined;
      const cursorRecordId =
        input.cursor.activeRecordCount === 0
          ? this.activeBranchBaseUuid
          : this.activeBranchRecords[input.cursor.activeRecordCount - 1]?.uuid;
      if (
        cursorRecordId !== input.cursor.recordId ||
        this.activeBranchRecords.at(-1)?.uuid !== endInclusiveRecordUuid
      ) {
        throw new Error('Transcript changed while recording branch checkpoint');
      }
      const candidate = resolveCompletedTurnBranchCandidateFromRecords({
        records: this.activeBranchRecords.slice(input.cursor.activeRecordCount),
        startExclusiveRecordUuid: input.cursor.recordId,
        pendingCallsAtStart: input.cursor.pendingToolCalls,
      });
      if (!candidate) return undefined;

      const checkpointUuid = randomUUID();
      const checkpoint: ChatRecord = {
        ...this.createBaseRecord('system'),
        uuid: checkpointUuid,
        parentUuid: endInclusiveRecordUuid,
        type: 'system',
        subtype: 'branch_checkpoint',
        systemPayload: {
          v: 1,
          startExclusiveRecordUuid: input.cursor.recordId,
          assistantRecordUuid: candidate.assistantRecordUuid,
        },
      };

      this.topologyFence = undefined;
      const checkpointWrite = this.appendRecordStrict(checkpoint);
      this.topologyFence = fence;
      await checkpointWrite;
      return { ...candidate, checkpointUuid };
    } finally {
      this.releaseTopologyFence(fence);
    }
  }

  async recordGoalState(
    recordUuid: string,
    payload: GoalStateRecordPayloadV2,
  ): Promise<ChatRecord> {
    const record: ChatRecord = {
      ...this.createBaseRecord('system'),
      uuid: recordUuid,
      type: 'system',
      subtype: 'goal_state',
      provenance: 'goal_control',
      systemPayload: {
        ...payload,
        snapshot: { ...payload.snapshot, activity: 'idle' },
      },
    };
    await this.appendRecordStrict(record);
    this.refreshGoalProjection(payload.snapshot.goal);
    return record;
  }

  /**
   * Keeps the sidebar goal marker independent of the live-only Goals
   * listing: the session catalog reads this sidecar from disk, so unloaded
   * and archived sessions show their marker too. Best-effort by contract —
   * the transcript stays canonical, and a sidecar failure only delays the
   * marker until the next transition or load (the same lag the PR badge
   * accepts). Called by the journal hook on every transition and once by
   * Config after goal restore, so sessions journaled before the sidecar
   * existed gain a marker on their next load. Managed logs own their
   * metadata and are skipped.
   *
   * 日本語
   * サイドバーのゴールの印を、稼働中のセッションだけを対象にする Goals の一覧から独立させます。セッションのカタログはディスクから補助ファイルを読むため、読み込んでいないセッションやアーカイブ済みセッションも印を表示できます。会話記録を正式な情報として保ち、補助ファイルに失敗した場合は次の状態変化や読み込みまで印の更新を待ちます。PR のバッジと同じ遅延を許容します。状態が変わるたびにジャーナルのフックから呼び、ゴールを復元した後にも Config が一度呼びます。補助ファイルの導入前に記録したセッションも、次に読み込む際に印を設定します。Managed ログは独自のメタデータを持つため、対象外です。
   */
  refreshGoalProjection(goal: GoalRecord | null): void {
    if (this.managedSink) return;
    const sessionId = this.getSessionId();
    const sidecarPath = path.join(
      this.ensureChatsDir(),
      `${sessionId}.goal.json`,
    );
    const mutation = goal
      ? writeSessionGoalSidecar(sidecarPath, projectGoalSidecar(goal))
      : deleteSessionGoalSidecar(sidecarPath);
    void mutation
      .then(() => {
        this.config.getSessionService().emitSessionGoalChanged(sessionId);
      })
      .catch((error) => {
        debugLogger.warn(
          `Goal sidecar write failed for ${sessionId}; the sidebar marker may lag until the next transition: ${error}`,
        );
      });
  }

  /**
   * Clears cached filesystem paths after Config swaps to a new working
   * directory. The recorder keeps session state, but future appends must
   * resolve the JSONL path through the updated Config.storage.
   *
   * 日本語
   * Config が新しい作業ディレクトリへ切り替わった後、キャッシュしたファイルシステムのパスを消去します。記録処理はセッションの状態を保持しますが、以降の追記では更新後の Config.storage を使って JSONL のパスを解決します。
   */
  resetStoragePaths(): void {
    if (this.writerLeaseRequired && this.state === 'active') {
      throw new SessionWriterUnavailableError();
    }
    this.chatsDirEnsured = false;
    this.cachedConversationFile = undefined;
    this.clearPrefixUuidBloom();
    this.resetExternalRecordIndex();
  }

  private getExecutionContext(): NonNullable<ChatRecord['executionContext']> {
    return {
      modelId: this.config.getModel(),
      authType: this.config.getAuthType(),
      approvalMode: this.config.getApprovalMode(),
    };
  }

  /**
   * Records a user message.
   * Queues the write immediately on the serialized async writer.
   *
   *
   * 日本語
   * ユーザーメッセージを記録し、直列化した非同期の書き込み処理へすぐに入れます。
   * message は API と同じ生の PartListUnion です。goalContext はこのメッセージを所有するゴールとターンを表します。promptPayload はユーザーが書いた表示用テキストとフックのコンテキストの由来を持ちます。promptId はこのターンの API の履歴項目と共有する ID、daemonPromptId はデーモンへ再送する通信上の ID です。
   * @param message The raw PartListUnion object as used with the API
   * @param goalContext Goal identity and turn that own this message
   * @param promptPayload User-authored display text and hook-context provenance
   * @param promptId Identity shared with this turn's API-history entry
   * @param daemonPromptId Transport identity replayed to the daemon
   */
  recordUserMessage(
    message: PartListUnion,
    goalContext?: GoalTurnPermit,
    promptPayload?: UserPromptRecordPayload,
    promptId?: string,
    daemonPromptId?: string,
  ): void {
    try {
      const record: ChatRecord = {
        ...this.createBaseRecord('user'),
        ...(promptPayload?.mod !== undefined && {
          provenance: 'mod_prompt' as const,
        }),
        executionContext: this.getExecutionContext(),
        ...(daemonPromptId ? { daemonPromptId } : {}),
        ...(goalContext ? { goalContext: copyGoalContext(goalContext) } : {}),
        message: createUserContent(message),
        ...(promptPayload ? { systemPayload: promptPayload } : {}),
        ...(promptId ? { promptId } : {}),
      };
      // Advance rewind associations only after the record is built, so a
      // rejected message cannot skew the projection.
      //
      // 日本語
      // 巻き戻しに使う対応付けを進めるのは、記録の構築が終わってからです。
      // 拒否したメッセージを反映して、整形した履歴がずれないようにします。
      this.trackTitleText(record);
      const turnId = getRecordRewindId(record);
      this.turnParentUuids.push(
        turnId && this.pendingHookTurnParents.has(turnId)
          ? this.pendingHookTurnParents.get(turnId)!
          : (record.parentUuid ?? null),
      );
      if (turnId) this.pendingHookTurnParents.delete(turnId);
      this.turnPromptIds.push(turnId);
      this.turnDaemonPromptIds.push(record.daemonPromptId);
      this.appendRecord(record, { projectPromptTitle: true });
    } catch (error) {
      debugLogger.error('Error saving user message:', error);
    }
  }

  getUserDisplayTextsForTitle(): ReadonlyArray<string | null | undefined> {
    return this.userDisplayTextsForTitle;
  }

  /** The keys of the messages the Mods submitted, which a title leaves out. （Mod が送ったメッセージのキーです。タイトルの生成には使いません。） */
  getModPromptKeysForTitle(): ReadonlySet<string> {
    return this.modPromptKeysForTitle;
  }

  /** User turns in the active transcript: the boundaries `/rewind` uses. （現行の会話記録のユーザーターンです。/rewind が境界として使います。） */
  getUserTurnCount(): number {
    return this.turnParentUuids.length;
  }

  recordGoalRuntimeMessage(
    message: PartListUnion,
    goalContext: GoalTurnPermit,
  ): void {
    try {
      const record: ChatRecord = {
        ...this.createBaseRecord('user'),
        subtype: 'goal_runtime',
        provenance: 'goal_runtime',
        goalContext: copyGoalContext(goalContext),
        message: createUserContent(message),
      };
      this.appendRecord(record);
    } catch (error) {
      debugLogger.error('Error saving Goal runtime message:', error);
    }
  }

  async recordGoalTurnEnd(
    toolCallId: string,
    goalContext: GoalTurnPermit,
  ): Promise<void> {
    await this.appendRecordStrict({
      ...this.createBaseRecord('system'),
      subtype: 'goal_turn_end',
      goalContext: copyGoalContext(goalContext),
      systemPayload: { toolCallId },
    });
  }

  /**
   * Records a user message drained while tool results are being submitted.
   *
   * The model sees these as extra user-role parts in the same API Content as
   * tool results. Keeping a distinct subtype lets resume reconstruct that shape
   * instead of replaying consecutive user-role entries.
   *
   * 日本語
   * ツール結果を送っている間に取り出したユーザーメッセージを記録します。
   * モデルには、ツール結果と同じ API の Content 内にある追加のユーザーロールの要素として届きます。個別の下位種別を保持することで、再開時にユーザーロールの項目を続けて再生せず、同じ形式を再構築できます。
   */
  recordMidTurnUserMessage(
    message: PartListUnion,
    displayText: string,
    goalContext?: GoalTurnPermit,
    attachmentReferences?: UserPromptAttachmentReference[],
  ): void {
    try {
      const record: ChatRecord = {
        ...this.createBaseRecord('user'),
        executionContext: this.getExecutionContext(),
        subtype: 'mid_turn_user_message',
        ...(goalContext ? { goalContext: copyGoalContext(goalContext) } : {}),
        message: createUserContent(message),
        systemPayload: {
          displayText,
          ...(attachmentReferences ? { attachmentReferences } : {}),
        },
      };
      this.appendRecord(record);
    } catch (error) {
      debugLogger.error('Error saving mid-turn user message:', error);
    }
  }

  /**
   * Records a cron-fired prompt.
   * Stored as a user-role message with subtype 'cron' so the UI
   * restores it as a notification item instead of a user turn.
   *
   * 日本語
   * cron が起動したプロンプトを記録します。ユーザーロールで subtype 'cron' として保存し、UI ではユーザーターンではなく通知項目として復元します。
   */
  recordCronPrompt(
    message: PartListUnion,
    displayText?: string,
    goalContext?: GoalTurnPermit,
  ): void {
    this.recordNotificationLike(
      message,
      'cron',
      displayText,
      undefined,
      goalContext,
    );
  }

  recordBackgroundTaskCompleted(payload: NotificationRecordPayload): void {
    try {
      const record: ChatRecord = {
        ...this.createBaseRecord('system'),
        subtype: 'background_task_completed',
        systemPayload: payload,
      };
      delete record.backgroundTurn;
      this.appendRecord(record);
    } catch (error) {
      debugLogger.error('Error saving background task completion:', error);
    }
  }

  /**
   * Records a background agent notification.
   * Stored as a user-role message with subtype 'notification' so the
   * UI restores it as an info item, not a user turn.
   *
   * `deliveredTurn` must be `true` exactly when the record IS the user entry
   * of a notification turn the `client.ts` send path admitted and went on to
   * send; copies persisted before the turn runs leave it unset so session
   * recovery can still trim them. See `ChatRecord.deliveredTurn` for what the
   * stamp does and does not guarantee.
   *
   * 日本語
   * バックグラウンドエージェントの通知を記録します。ユーザーロールで subtype 'notification' として保存し、UI ではユーザーターンではなく情報項目として復元します。
   * client.ts の送信経路が受け付けて送信へ進んだ通知ターンのユーザー項目にだけ、deliveredTurn を true に設定します。ターンの実行より前に保存したコピーは未設定のままにし、セッション復旧で除けるようにします。この印が意味する範囲は ChatRecord.deliveredTurn を参照してください。
   */
  recordNotification(
    message: PartListUnion,
    displayText?: string,
    backgroundTask?: NotificationRecordPayload['backgroundTask'],
    goalContext?: GoalTurnPermit,
    deliveredTurn?: boolean,
    teammateTurn?: boolean,
  ): void {
    this.recordNotificationLike(
      message,
      'notification',
      displayText,
      backgroundTask,
      goalContext,
      deliveredTurn,
      teammateTurn,
    );
  }

  /**
   * Durably records a daemon-delivered notification before its sender is
   * acknowledged. Unlike the ordinary in-process notification path, this
   * rejects when the writer is unavailable or the append fails.
   *
   * 日本語
   * デーモンが届ける通知を、送信元へ受領を返す前に永続化します。通常のプロセス内の通知経路と異なり、書き込み処理が利用できないか、追記に失敗した場合は拒否します。
   */
  async recordNotificationStrict(
    message: PartListUnion,
    displayText?: string,
    backgroundTask?: NotificationRecordPayload['backgroundTask'],
  ): Promise<void> {
    await this.appendRecordStrict(
      this.createNotificationRecord(
        message,
        'notification',
        displayText,
        backgroundTask,
      ),
    );
  }

  /**
   * Durably records a session multi-agent record (`agent_mention` or
   * `agent_message`) the daemon asked the ACP child to write, and returns
   * its uuid (the agents' read-cursor anchor) and its own timestamp, so a live
   * update can carry exactly what replay will.
   *
   * Written as `type: 'user'` so the main model reads it as input on its next
   * turn (resume rebuilds it through `appendApiHistoryRecord`). It never
   * starts a turn, never feeds the auto title (only subtype-less user records
   * do), and is never trimmed as a cold notification.
   *
   * Idempotent per `recordKey`, durably: the key is persisted on the record
   * (`externalRecordKey`) and a repeat returns the existing record with
   * `created: false`, also after a restart (see
   * {@link findExternalAgentRecord}).
   *
   * Managed sessions: `ManagedSessionRecordSink.canCarry` has no mapping for
   * these subtypes, so `appendRecordStrict` throws
   * `ManagedSessionRecordRefusedError` before queueing. That refusal is left
   * in place on purpose and propagates to the caller, which reports the
   * feature as not supported in managed sessions.
   * TODO(multi-agent): add a managed mapping if managed sessions need agents.
   *
   * 日本語
   * デーモンが ACP の子プロセスに書くよう求めたセッションのマルチエージェント記録（agent_mention または agent_message）を永続化します。エージェントの読み取りカーソルの基準となる uuid と記録自身の時刻を返します。リアルタイムの更新から、再生時と同じ情報を届けるためです。
   * type: 'user' として書き、次のターンでメインのモデルが入力として読みます。再開時は appendApiHistoryRecord で復元します。新しいターンは始めず、下位種別のないユーザー記録だけが対象の自動タイトルにも使わず、送信前の通知として切り詰めることもありません。
   * recordKey ごとに冪等です。externalRecordKey を記録に永続化するため、再起動後も再送を受けると既存の記録を created: false で返します。findExternalAgentRecord を参照してください。
   * Managed セッションの ManagedSessionRecordSink.canCarry にはこれらの下位種別の変換規則がありません。appendRecordStrict はキューに入れる前に ManagedSessionRecordRefusedError を投げます。この拒否は意図して維持しており、呼び出し元は Managed セッションで機能が利用できないと報告します。Managed セッションでエージェントが必要になった場合は変換規則を追加します。
   */
  async recordExternalAgentRecordStrict(
    input:
      | {
          kind: 'agent_mention';
          modelText: string;
          payload: AgentMentionRecordPayload;
          recordKey: string;
        }
      | {
          kind: 'agent_message';
          modelText: string;
          payload: AgentMessageRecordPayload;
          recordKey: string;
        },
  ): Promise<ExternalAgentRecordRef & { created: boolean }> {
    const existing = await this.findExternalAgentRecord(input.recordKey);
    if (existing) return { ...existing, created: false };
    const generation = this.externalRecordIndexGeneration;
    const record: ChatRecord = {
      ...this.createBaseRecord('user'),
      subtype: input.kind,
      provenance:
        input.kind === 'agent_mention' && input.payload.author === undefined
          ? 'real_user'
          : 'external_agent',
      message: createUserContent([{ text: input.modelText }]),
      systemPayload: input.payload,
      externalRecordKey: input.recordKey,
      ...(input.kind === 'agent_message'
        ? {
            agentId: input.payload.author.agentId,
            agentName: input.payload.author.name,
            ...(input.payload.author.color
              ? { agentColor: input.payload.author.color }
              : {}),
          }
        : {}),
    };
    // Not part of any background notification turn.
    //
    // 日本語
    // バックグラウンド通知のターンには属しません。
    delete record.backgroundTurn;
    await this.appendRecordStrict(record);
    const ref = { uuid: record.uuid, timestamp: record.timestamp };
    // A rebuilt index (generation moved) reads this record from disk instead.
    //
    // 日本語
    // 世代が進んでインデックスを再構築した場合は、この記録をディスクから読みます。
    if (generation === this.externalRecordIndexGeneration) {
      this.externalRecordIndex?.set(input.recordKey, ref);
    }
    return { ...ref, created: true };
  }

  /**
   * The external record written for `recordKey` on the active chain, if any.
   * The first call reads the transcript once (`readActiveTranscriptChain`);
   * later calls are answered from memory. Throws when that read fails, so a
   * caller never mistakes an unreadable transcript for a missing record.
   *
   * 日本語
   * 現行の連鎖で recordKey 用に書いた外部記録があれば返します。初回は readActiveTranscriptChain で会話記録を一度読み、以降はメモリから返します。読み込みに失敗した場合は例外を投げるため、読めない会話記録を、記録がないものと呼び出し元が取り違えません。
   */
  async findExternalAgentRecord(
    recordKey: string,
  ): Promise<ExternalAgentRecordRef | undefined> {
    return (await this.loadExternalRecordIndex()).get(recordKey);
  }

  private loadExternalRecordIndex(): Promise<
    Map<string, ExternalAgentRecordRef>
  > {
    if (this.externalRecordIndex) {
      return Promise.resolve(this.externalRecordIndex);
    }
    if (this.externalRecordIndexLoad) return this.externalRecordIndexLoad;
    const generation = this.externalRecordIndexGeneration;
    const load = (async () => {
      const index = new Map<string, ExternalAgentRecordRef>();
      // Nothing persisted yet (a fresh session, whose transcript cannot be
      // loaded at all), or a Managed log, which refuses these records anyway.
      //
      // 日本語
      // まだ何も永続化していない新規セッションでは会話記録自体を読み込めません。
      // Managed ログでも同様です。そちらではこの種類の記録を拒否します。
      if (this.lastPersistedRecordUuid !== null && !this.managedSink) {
        for (const record of await this.readActiveTranscriptChain()) {
          if (
            typeof record.externalRecordKey === 'string' &&
            (record.subtype === 'agent_mention' ||
              record.subtype === 'agent_message')
          ) {
            index.set(record.externalRecordKey, {
              uuid: record.uuid,
              timestamp: record.timestamp,
            });
          }
        }
      }
      return index;
    })();
    this.externalRecordIndexLoad = load;
    void load.then(
      (index) => {
        if (this.externalRecordIndexLoad !== load) return;
        this.externalRecordIndexLoad = undefined;
        if (generation === this.externalRecordIndexGeneration) {
          this.externalRecordIndex = index;
        }
      },
      () => {
        // Retried on the next call.
        //
        // 日本語
        // 次に呼び出したときに再試行します。
        if (this.externalRecordIndexLoad === load) {
          this.externalRecordIndexLoad = undefined;
        }
      },
    );
    return load;
  }

  private resetExternalRecordIndex(): void {
    this.externalRecordIndexGeneration += 1;
    this.externalRecordIndex = undefined;
    this.externalRecordIndexLoad = undefined;
  }

  private recordNotificationLike(
    message: PartListUnion,
    subtype: 'notification' | 'cron',
    displayText?: string,
    backgroundTask?: NotificationRecordPayload['backgroundTask'],
    goalContext?: GoalTurnPermit,
    deliveredTurn?: boolean,
    teammateTurn?: boolean,
  ): void {
    try {
      const record = this.createNotificationRecord(
        message,
        subtype,
        displayText,
        backgroundTask,
        goalContext,
        deliveredTurn,
        teammateTurn,
      );
      this.appendRecord(record);
    } catch (error) {
      debugLogger.error(`Error saving ${subtype} record:`, error);
    }
  }

  private createNotificationRecord(
    message: PartListUnion,
    subtype: 'notification' | 'cron',
    displayText?: string,
    backgroundTask?: NotificationRecordPayload['backgroundTask'],
    goalContext?: GoalTurnPermit,
    deliveredTurn?: boolean,
    teammateTurn?: boolean,
  ): ChatRecord {
    return {
      ...this.createBaseRecord('user'),
      subtype,
      provenance: 'system',
      ...(goalContext ? { goalContext: copyGoalContext(goalContext) } : {}),
      ...(deliveredTurn ? { deliveredTurn: true } : {}),
      ...(teammateTurn ? { teammateTurn: true } : {}),
      message: createUserContent(message),
      systemPayload: displayText
        ? {
            displayText,
            ...(backgroundTask ? { backgroundTask } : {}),
          }
        : undefined,
    };
  }

  /**
   * Tokens billed to the Goal turn that is currently open.
   *
   * One entry, not a map: the Goal runtime holds a single permit at a time, so
   * a record stamped with a different turn id means the previous turn is over
   * and its total was either already taken or is no longer wanted.
   *
   * 日本語
   * 現在実行中のゴールのターンに計上したトークンです。
   * マップではなく一件だけ保持します。ゴールのランタイムは一度に一つの実行許可しか持たないので、別のターン ID の記録が来た時点で、それまでのターンは終わっています。その使用量は取り出し済みか、もう必要ありません。
   */
  private goalTurnSpend?: { turnId: string; tokens: number };

  private accumulateGoalTurnTokens(
    turnId: string,
    usage: GenerateContentResponseUsageMetadata,
  ): void {
    this.billGoalTurnTokens(turnId, usage.totalTokenCount ?? 0);
  }

  billGoalTurnTokens(turnId: string, total: number): void {
    if (typeof total !== 'number' || !Number.isFinite(total) || total <= 0) {
      return;
    }
    if (this.goalTurnSpend?.turnId !== turnId) {
      this.goalTurnSpend = { turnId, tokens: 0 };
    }
    this.goalTurnSpend.tokens += total;
  }

  /**
   * The tokens billed to `turnId`, consuming them so a turn is counted once.
   *
   * Answers zero for a turn that spent nothing, that was never opened, or
   * whose total has already been taken — a Goal with no model calls in a turn
   * bills nothing rather than guessing.
   *
   * 日本語
   * turnId に計上したトークンを返し、同じターンを一度だけ数えるよう保持値を消費します。
   * 何も使用しなかった、開始しなかった、または使用量を取り出し済みのターンには 0 を返します。モデル呼び出しがないターンの値を推測して計上しません。
   */
  takeGoalTurnTokens(turnId: string): number {
    if (this.goalTurnSpend?.turnId !== turnId) return 0;
    const { tokens } = this.goalTurnSpend;
    this.goalTurnSpend = undefined;
    return tokens;
  }

  /**
   * Evidence-bearing tool results recorded in the Goal turn that is currently
   * open. Single entry for the same reason the spend is.
   *
   * 日本語
   * 現在実行中のゴールのターンで、根拠にできるツール結果として記録したものです。トークン使用量と同じ理由で一件分だけ保持します。
   */
  private goalTurnToolResults?: { turnId: string; count: number };

  private accumulateGoalTurnToolResult(turnId: string): void {
    if (this.goalTurnToolResults?.turnId !== turnId) {
      this.goalTurnToolResults = { turnId, count: 0 };
    }
    this.goalTurnToolResults.count += 1;
  }

  /**
   * The evidence-bearing tool results `turnId` recorded, consuming them so a
   * turn is counted once.
   *
   * `get_goal` and `update_goal` results are excluded: they are the Goal
   * runtime talking to itself, and a turn that only reads its own state is
   * exactly the idling this count exists to notice.
   *
   * 日本語
   * turnId で記録した根拠にできるツール結果です。取り出すと消費し、同じターンを一度だけ数えます。
   * get_goal と update_goal は、ゴールのランタイムが自身の状態をやり取りする結果なので除きます。自身の状態を読むだけで進まないターンを検出するための集計だからです。
   */
  takeGoalTurnToolResults(turnId: string): number {
    if (this.goalTurnToolResults?.turnId !== turnId) return 0;
    const { count } = this.goalTurnToolResults;
    this.goalTurnToolResults = undefined;
    return count;
  }

  /**
   * Records an assistant turn with all available data.
   * Queues the write immediately on the serialized async writer.
   *
   *
   * 日本語
   * 利用できる全データとともにアシスタントターンを記録します。直列化した非同期の書き込み処理へすぐに入れます。
   * data.message はモデル応答の生の PartListUnion、data.model はモデル名、data.tokens はトークンの使用量、data.contextWindowSize はコンテキスト枠の大きさです。data.toolCallsMetadata は UI の復旧に使う補足付きのツール呼び出し情報です。
   * @param data.message The raw PartListUnion object from the model response
   * @param data.model The model name
   * @param data.tokens Token usage statistics
   * @param data.contextWindowSize Context window size of the model
   * @param data.toolCallsMetadata Enriched tool call info for UI recovery
   */
  recordAssistantTurn(data: {
    model: string;
    message?: PartListUnion;
    tokens?: GenerateContentResponseUsageMetadata;
    contextWindowSize?: number;
    goalContext?: GoalTurnPermit;
  }): void {
    try {
      const record: ChatRecord = {
        ...this.createBaseRecord('assistant'),
        model: data.model,
        ...(data.goalContext
          ? { goalContext: copyGoalContext(data.goalContext) }
          : {}),
      };

      if (data.message !== undefined) {
        record.message = createModelContent(data.message);
      }

      if (data.tokens) {
        record.usageMetadata = data.tokens;
        if (data.goalContext) {
          this.accumulateGoalTurnTokens(data.goalContext.turnId, data.tokens);
        }
      }

      if (data.contextWindowSize !== undefined) {
        record.contextWindowSize = data.contextWindowSize;
      }

      this.appendRecord(record);
      this.maybeTriggerAutoTitle();
    } catch (error) {
      debugLogger.error('Error saving assistant turn:', error);
    }
  }

  async recordRealtimeConversation(
    entries: ReadonlyArray<{
      role: 'user' | 'assistant';
      text: string;
    }>,
    model: string,
  ): Promise<void> {
    for (const entry of entries) {
      const record: ChatRecord = {
        ...this.createBaseRecord(entry.role),
        subtype: 'realtime_message',
        message:
          entry.role === 'user'
            ? createUserContent([{ text: entry.text }])
            : createModelContent([{ text: entry.text }]),
        ...(entry.role === 'assistant' ? { model } : {}),
      };
      await this.appendRecordStrict(record);
    }
  }

  /**
   * Fire-and-forget: after an assistant turn is recorded, attempt to generate
   * a short session title from the conversation so far. Runs at most once per
   * process lifetime per session and only when:
   *
   * - No title is already set (auto must never overwrite a manual rename,
   *   and we don't need to regenerate an existing auto title mid-session).
   * - A fast model is configured — the service itself also guards this,
   *   but checking here avoids paying for the import/history load when
   *   there's no point.
   *
   * Errors are swallowed. The title is best-effort and must never surface
   * as a user-visible error or interrupt recording.
   *
   * 日本語
   * アシスタントターンの記録後、これまでの会話から短いセッションタイトルを生成します。完了を待たず、同じプロセスの同じセッションで高々一度、次の条件を満たす場合に試します。
   * タイトルがまだ設定されていないことが必要です。手動の名前変更を上書きせず、セッション中に既存の自動タイトルを再生成する必要もありません。
   * 高速モデルの設定が必要です。サービス自身も検査しますが、ここで確認すれば、生成できない場合のインポートや履歴の読み込みを省けます。
   * 生成に失敗してもそのエラーは処理し、ユーザーに表示したり会話の記録を止めたりしません。
   */
  private maybeTriggerAutoTitle(): void {
    if (this.currentCustomTitle) return;
    if (this.writeFailure) return;
    if (this.pendingExplicitTitleWrites > 0) return;
    if (this.autoTitleController) return;
    if (this.autoTitleAttempts >= AUTO_TITLE_ATTEMPT_CAP) return;
    // Opt-out env var — lets users silence auto-titling without having to
    // unset their fast model (which would break `/rename --auto`, recap,
    // compression, and other fast-model features).
    //
    // 日本語
    // 環境変数で自動タイトルだけを無効にできます。
    // 高速モデルの設定を消す必要がないので、/rename --auto、要約、
    // 圧縮など、ほかの高速モデルの機能は使い続けられます。
    if (autoTitleDisabledByEnv()) return;
    // Headless/one-shot CLI flows (`qwen -p "…"`, cron, CI scripts) run a
    // single prompt and throw the session away. Spending fast-model tokens
    // on a title no one will ever resume is pure waste; skip entirely.
    // Daemon (ACP) sessions are long-lived and user-resumable, so they
    // DO need auto-titles even though `isInteractive()` returns false
    // (the ACP child is spawned with pipe stdio, not a TTY).
    //
    // 日本語
    // qwen -p "…"、cron、CI スクリプトなど、ヘッドレスまたは一回限りの CLI の処理は
    // 一件のプロンプトを実行してセッションを破棄します。
    // 誰も再開しないセッションのタイトルへ高速モデルのトークンを使わないよう、生成を省きます。
    // デーモンの ACP セッションは長く続き、ユーザーが再開できます。
    // そのため isInteractive() が false でも自動タイトルを付けます。
    // ACP の子プロセスは TTY ではなくパイプの標準入出力で起動します。
    if (
      !this.config.isInteractive() &&
      !this.config.getExperimentalZedIntegration()
    ) {
      return;
    }
    const fastModel = this.config.getFastModel();
    if (!fastModel) return;

    this.autoTitleAttempts++;
    const controller = new AbortController();
    this.autoTitleController = controller;

    void (async () => {
      try {
        const outcome = await tryGenerateSessionTitle(
          this.config,
          controller.signal,
          this.userDisplayTextsForTitle,
          this.modPromptKeysForTitle,
        );
        if (!outcome.ok) return;
        if (controller.signal.aborted) return;
        // Any explicit title, including `/rename --auto`, wins over this
        // background attempt even while its durable write is still pending.
        //
        // 日本語
        // /rename --auto を含む明示的なタイトル指定は、このバックグラウンドの試行より優先します。
        // 永続化する書き込みが保留中でも同じです。
        if (this.currentCustomTitle) return;
        if (this.pendingExplicitTitleWrites > 0) return;
        if (this.writeFailure) return;
        // Cross-process guard: another CLI tab writing to the same JSONL
        // could have renamed (manually) since we started. Re-read the file's
        // latest title record before we append so we don't clobber it.
        // Cost is one 64KB tail read; happens once per successful generation.
        //
        // 日本語
        // プロセスをまたぐ保護です。同じ JSONL へ書き込む別の CLI タブで、
        // この試行を始めた後に手動で名前を変更している可能性があります。
        // そのタイトルを上書きしないよう、追記する前にファイルの最新のタイトル記録を読み直します。
        // 読み直しは末尾の 64 KB 一回で、生成に成功した場合にだけ行います。
        try {
          const sessionService = this.config.getSessionService();
          const onDisk = sessionService.getSessionTitleInfo(
            this.config.getSessionId(),
          );
          if (onDisk.source === 'manual') {
            // Sync in-memory state with what landed on disk so subsequent
            // turns don't retry against a stale cache.
            //
            // 日本語
            // ディスクに書かれた値へメモリの状態を合わせ、
            // 古いキャッシュを基に次のターンで再試行しないようにします。
            this.currentCustomTitle = onDisk.title;
            this.currentTitleSource = 'manual';
            return;
          }
        } catch {
          // Best-effort — if the re-read fails for any reason, fall through
          // to the in-process check (which already passed) and proceed.
          //
          // 日本語
          // 何らかの理由で読み直しに失敗した場合は、その失敗を許容します。
          // すでに通過したプロセス内の検査を根拠に続行します。
        }
        if (controller.signal.aborted) return;
        if (this.currentCustomTitle) return;
        if (this.pendingExplicitTitleWrites > 0) return;
        if (this.writeFailure) return;
        await this.persistCustomTitle(outcome.title, 'auto');
      } catch (err) {
        // Don't permanently disable: transient failures (network blips, rate
        // limits, bad UTF-16 in one turn's history) should still allow a
        // later turn to retry. The attempt cap bounds total waste.
        //
        // 日本語
        // 一時的なネットワーク障害やレート制限、あるターンの履歴にある不正な UTF-16 で
        // 失敗しても、以降の生成は無効にしません。
        // 後のターンで再試行でき、全体の試行回数は上限で制限します。
        debugLogger.warn(
          `Auto-title generation failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      } finally {
        // Clear only if we're still the active controller — `finalize()`
        // may have swapped to a new one during a subsequent session, and
        // we shouldn't overwrite that.
        //
        // 日本語
        // 自身がまだ有効なコントローラーである場合だけ値を消します。
        // 後続のセッションに切り替わる間に finalize() が
        // 別のコントローラーへ差し替えた場合は、上書きしません。
        if (this.autoTitleController === controller) {
          this.autoTitleController = undefined;
        }
      }
    })();
  }

  /**
   * Records tool results (function responses) sent back to the model.
   * Queues the write immediately on the serialized async writer.
   *
   *
   * 日本語
   * モデルへ返したツール結果（関数の応答）を記録し、直列化した非同期の書き込み処理にすぐ入れます。
   * message は functionResponse の要素を持つ生の PartListUnion オブジェクトです。toolCallResult は UI の復旧に使う、任意のツール呼び出しの結果です。
   * @param message The raw PartListUnion object with functionResponse parts
   * @param toolCallResult Optional tool call result info for UI recovery
   */
  recordToolResult(
    message: PartListUnion,
    toolCallResult?: Partial<ToolCallResponseInfo> & { status: Status },
    options?: RecordToolResultOptions,
  ): void {
    try {
      const record = this.createToolResultRecord(
        message,
        toolCallResult,
        options,
      );
      if (options?.goalContext && options.provenance !== 'goal_runtime')
        this.accumulateGoalTurnToolResult(options.goalContext.turnId);
      this.appendRecord(record);
    } catch (error) {
      debugLogger.error('Error saving tool result:', error);
    }
  }

  private createToolResultRecord(
    message: PartListUnion,
    toolCallResult?: Partial<ToolCallResponseInfo> & { status: Status },
    options?: RecordToolResultOptions,
  ): ChatRecord {
    const persistedOutputFiles = toolCallResult?.persistedOutputFiles;
    const artifacts = [
      toolResultBoundaryArtifact(
        persistedOutputFiles,
        toolCallResult?.artifacts,
      ),
    ];
    const inputDisplay = toolCallResult?.resultDisplay;
    const inputValues = () => [
      ...toolResultPartDiagnosticValues(message),
      ...(shellResultText(inputDisplay) !== undefined
        ? [
            {
              representation: 'display' as const,
              value: shellResultText(inputDisplay)!,
            },
          ]
        : []),
    ];
    let recordingToolCallResult:
      | (Partial<ToolCallResponseInfo> & { status: Status })
      | undefined;
    if (toolCallResult) {
      const recordableToolCallResult = { ...toolCallResult };
      delete recordableToolCallResult.persistedOutputFiles;
      delete recordableToolCallResult.boundaryArtifact;
      recordingToolCallResult = sanitizeToolCallResultForRecording(
        recordableToolCallResult,
      );
      if (
        typeof recordingToolCallResult.resultDisplay === 'object' &&
        recordingToolCallResult.resultDisplay !== null &&
        'type' in recordingToolCallResult.resultDisplay &&
        recordingToolCallResult.resultDisplay.type === 'task_execution'
      ) {
        const taskResult =
          recordingToolCallResult.resultDisplay as AgentResultDisplay;
        recordingToolCallResult = {
          ...recordingToolCallResult,
          resultDisplay: { ...taskResult, toolCalls: [] },
        };
      }
    }
    const outputDisplay = recordingToolCallResult?.resultDisplay;
    let displayMutated: boolean | undefined;
    const mutated = () =>
      (displayMutated ??= !isDeepStrictEqual(inputDisplay, outputDisplay));
    observeToolResultBoundary({
      stage: 'recorder_input',
      sessionId: this.getSessionId(),
      toolCallId: toolCallResult?.callId,
      artifacts,
      mutated,
      values: inputValues,
    });
    observeToolResultBoundary({
      stage: 'recorder_output',
      sessionId: this.getSessionId(),
      toolCallId: toolCallResult?.callId,
      artifacts,
      mutated,
      values: () => [
        ...toolResultPartDiagnosticValues(message),
        ...(shellResultText(outputDisplay) !== undefined
          ? [
              {
                representation: 'display' as const,
                value: shellResultText(outputDisplay)!,
              },
            ]
          : []),
      ],
    });

    const record: ChatRecord = {
      ...this.createBaseRecord('tool_result'),
      ...(options?.subtype ? { subtype: options.subtype } : {}),
      ...(options?.goalContext
        ? { goalContext: copyGoalContext(options.goalContext) }
        : {}),
      ...(options?.provenance ? { provenance: options.provenance } : {}),
      message: createUserContent(message),
    };

    if (recordingToolCallResult) {
      record.toolCallResult = recordingToolCallResult;
    }

    return record;
  }

  assertRestoreToolBranchAnchor(input: {
    sessionId: string;
    originalCallId: string;
    name: string;
    args: Record<string, unknown>;
    promptId?: string;
  }): void {
    if (this.topologyFence)
      throw new Error('Transcript topology transaction already active');
    this.resolveRestoreToolBranchAnchor(input);
  }

  private resolveRestoreToolBranchAnchor(input: {
    sessionId: string;
    originalCallId: string;
    name: string;
    args: Record<string, unknown>;
    promptId?: string;
  }) {
    if (input.sessionId !== this.getSessionId() || this.managedSink)
      throw new Error('Restore branch does not own this session recorder');
    if (this.writeFailure) throw this.writeFailure;
    if (!this.acceptingWrites || this.state !== 'active')
      throw new SessionWriterUnavailableError();
    const matches = this.activeBranchRecords.flatMap((record, index) =>
      (record.message?.parts ?? []).flatMap((part) =>
        part.functionCall?.id === input.originalCallId
          ? [{ record, index, call: part.functionCall }]
          : [],
      ),
    );
    if (matches.length !== 1)
      throw new Error('Restore call anchor is missing or ambiguous');
    const anchor = matches[0];
    if (
      anchor.record.type !== 'assistant' ||
      anchor.record.sessionId !== input.sessionId ||
      typeof anchor.call.name !== 'string' ||
      getToolCallFingerprint(
        canonicalToolName(anchor.call.name),
        anchor.call.args,
      ) !== getToolCallFingerprint(canonicalToolName(input.name), input.args) ||
      (input.promptId !== undefined &&
        this.activeBranchRecords
          .slice(0, anchor.index + 1)
          .findLast(
            (record) => record.type === 'user' && record.subtype === undefined,
          )?.promptId !== input.promptId)
    )
      throw new Error('Restore call anchor does not match the checkpoint');
    return anchor;
  }

  async restoreToolBranch(input: {
    sessionId: string;
    originalCallId: string;
    name: string;
    args: Record<string, unknown>;
    promptId?: string;
    execution: { callId: string; name: string; args: Record<string, unknown> };
    responseParts: readonly Part[];
    toolCallResult: Partial<ToolCallResponseInfo> & { status: Status };
    options?: RecordToolResultOptions;
    truncatedCount: number;
    survivingFileHistorySnapshots: readonly FileHistorySnapshot[];
    isCurrent: () => boolean;
  }): Promise<boolean> {
    if (!input.isCurrent()) return false;
    if (input.sessionId !== this.getSessionId() || this.managedSink)
      throw new Error('Restore branch does not own this session recorder');
    if (this.writeFailure) throw this.writeFailure;
    if (!this.acceptingWrites || this.state !== 'active')
      throw new SessionWriterUnavailableError();
    if (this.topologyFence)
      throw new Error('Transcript topology transaction already active');
    if (
      canonicalToolName(input.execution.name) !== canonicalToolName(input.name)
    )
      throw new Error('Restore completion does not match the checkpoint tool');
    const responseParts = structuredClone([...input.responseParts]);
    const responses = responseParts.filter((part) => part.functionResponse);
    if (
      responses.length !== 1 ||
      responses[0].functionResponse?.id !== input.execution.callId ||
      typeof responses[0].functionResponse.name !== 'string' ||
      canonicalToolName(responses[0].functionResponse.name) !==
        canonicalToolName(input.name) ||
      input.toolCallResult.callId !== input.execution.callId ||
      !['success', 'error', 'cancelled'].includes(input.toolCallResult.status)
    )
      throw new Error(
        'Restore completion has no unique real terminal response',
      );
    const snapshots =
      input.survivingFileHistorySnapshots.map(serializeSnapshot);
    const tail = this.lastRecordUuid;
    const fence: TranscriptTopologyFence = { buffered: [] };
    this.topologyFence = fence;
    const strict = (record: ChatRecord) => {
      this.topologyFence = undefined;
      const pending = this.appendRecordStrict(record);
      this.topologyFence = fence;
      return pending;
    };
    const projectTurns = (records: readonly ChatRecord[]) => {
      const turns = collectSessionTurnState(records, this.getSessionId());
      this.turnParentUuids = turns.turnParentUuids;
      this.turnPromptIds = turns.turnPromptIds;
      this.turnDaemonPromptIds = turns.turnDaemonPromptIds;
      this.pendingHookTurnParents.clear();
      this.userDisplayTextsForTitle.length = 0;
      this.modPromptKeysForTitle.clear();
      for (const record of records) {
        if (record.type === 'user' && record.subtype === undefined)
          this.trackTitleText(record);
      }
    };
    let committed = false;
    try {
      await this.flush();
      if (!input.isCurrent() || input.sessionId !== this.getSessionId())
        return false;
      if (
        fence.buffered.some(
          ({ record }) =>
            record.type === 'user' ||
            record.type === 'assistant' ||
            record.type === 'tool_result' ||
            record.subtype === 'rewind' ||
            record.subtype === 'chat_compression',
        )
      )
        throw new Error(
          'Restore branch received a concurrent conversation write',
        );
      if (this.lastRecordUuid !== tail || this.lastPersistedRecordUuid !== tail)
        throw new Error('Restore branch changed while flushing');
      const {
        record: anchor,
        index,
        call,
      } = this.resolveRestoreToolBranchAnchor(input);
      const retained = this.activeBranchRecords.slice(0, index + 1);
      const metadataKinds = new Set([
        'custom_title',
        'parent_session',
        'session_source',
        'session_model',
        'session_approval_mode',
        'session_workflow_mode',
        'attribution_snapshot',
      ]);
      const metadata = new Map<string, ChatRecord>();
      for (const record of this.activeBranchRecords.slice(index + 1)) {
        if (
          record.type === 'system' &&
          record.subtype &&
          metadataKinds.has(record.subtype)
        )
          metadata.set(record.subtype, record);
      }
      responses[0].functionResponse!.id = input.originalCallId;
      responses[0].functionResponse!.name = call.name;
      const resultRecord = this.createToolResultRecord(
        responseParts,
        {
          ...input.toolCallResult,
          callId: input.originalCallId,
        },
        input.options,
      );
      const rewind: ChatRecord = {
        ...this.createBaseRecord('system'),
        parentUuid: anchor.uuid,
        type: 'system',
        subtype: 'rewind',
        systemPayload: { truncatedCount: input.truncatedCount },
      };
      // The trusted caller owns chat/revision/turn admission; commit has no await gap.
      //
      // 日本語
      // 信頼済みの呼び出し元がチャット、リビジョン、ターンの受け付けを管理します。確定処理の途中には await がありません。
      if (!input.isCurrent()) return false;
      const rewindWrite = strict(rewind);
      committed = true;
      this.advanceBranch();
      projectTurns(retained);
      this.resetExternalRecordIndex();
      this.lastAttributionSnapshotJson = undefined;
      await rewindWrite;
      resultRecord.parentUuid = this.lastRecordUuid;
      if (
        input.options?.goalContext &&
        input.options.provenance !== 'goal_runtime'
      )
        this.accumulateGoalTurnToolResult(input.options.goalContext.turnId);
      await strict(resultRecord);
      for (const record of metadata.values()) {
        await strict({
          ...record,
          ...this.createBaseRecord('system'),
          type: 'system',
          subtype: record.subtype,
        });
      }
      if (snapshots.length) {
        await strict({
          ...this.createBaseRecord('system'),
          type: 'system',
          subtype: 'file_history_snapshot',
          systemPayload: { snapshots },
        });
      }
      return true;
    } finally {
      this.releaseTopologyFence(fence);
      if (committed && !this.writeFailure)
        projectTurns(this.activeBranchRecords);
    }
  }

  /**
   * Records a slash command invocation as a system record. This keeps the model
   * history clean while allowing resume to replay UI output for commands like
   * /about.
   *
   * 日本語
   * スラッシュコマンドの呼び出しをシステム記録として保存します。モデルの履歴に入れず、再開時は /about などのコマンドの UI 出力を再生できます。
   */
  recordSlashCommand(payload: SlashCommandRecordPayload): void {
    try {
      const record: ChatRecord = {
        ...this.createBaseRecord('system'),
        type: 'system',
        subtype: 'slash_command',
        systemPayload: payload,
      };

      this.appendRecord(record);
    } catch (error) {
      debugLogger.error('Error saving slash command record:', error);
    }
  }

  /**
   * Records the omni passive media-memory recall payload injected into the
   * model-bound request (memory design M §9.3, D10 sideQuery mode). The
   * reminder is assembled AFTER the user record is persisted, so without
   * this record the transcript would never show what memory the model was
   * given — the trajectory exporter reads it back as `turn.recall`.
   *
   * 日本語
   * モデルへ送るリクエストに挿入した、マルチモーダルメディアの記憶を受動的に想起した内容を記録します。メモリの設計 M §9.3 の D10 の sideQuery モードを参照してください。リマインダーを組み立てるのはユーザーの記録を永続化した後なので、これを記録しないとモデルに渡した記憶が会話記録に現れません。実行の軌跡をエクスポートする処理が turn.recall として読み戻します。
   */
  recordOmniRecallReminder(payload: unknown): void {
    try {
      const record: ChatRecord = {
        ...this.createBaseRecord('system'),
        type: 'system',
        subtype: 'omni_recall',
        systemPayload: payload as ChatRecord['systemPayload'],
      };

      this.appendRecord(record);
    } catch (error) {
      debugLogger.error('Error saving omni recall record:', error);
    }
  }

  recordMemoryCatalogSnapshot(snapshot: Part): void {
    try {
      this.appendRecord({
        ...this.createBaseRecord('system'),
        type: 'system',
        subtype: 'memory_catalog_snapshot',
        message: { role: 'user', parts: [snapshot] },
      });
    } catch (error) {
      debugLogger.error('Error saving memory catalog snapshot:', error);
    }
  }

  recordPermissionContextSnapshot(snapshot: Part): void {
    try {
      this.appendRecord({
        ...this.createBaseRecord('system'),
        type: 'system',
        subtype: 'permission_context_snapshot',
        message: { role: 'user', parts: [snapshot] },
      });
    } catch (error) {
      debugLogger.error('Error saving permission context snapshot:', error);
    }
  }

  /**
   * Records a chat compression checkpoint as a system record. This keeps the UI
   * history immutable while allowing resume/continue flows to reconstruct the
   * compressed model-facing history from the stored snapshot.
   *
   * 日本語
   * チャット圧縮のチェックポイントをシステム記録として保存します。UI の履歴を維持したまま、保存したスナップショットから /resume や /continue でモデル向けの圧縮済み履歴を再構築できます。
   */
  recordChatCompression(payload: ChatCompressionRecordPayload): void {
    try {
      // Own the containers before hook rescue replaces parts on live entries;
      // spread preserves the symbol metadata used to derive prompt identities.
      //
      // 日本語
      // フックの復旧処理が稼働中の項目の要素を置き換える前に、コンテナを複製します。
      // スプレッドにより、プロンプトの識別情報に使うシンボルのメタデータも引き継ぎます。
      const compressedHistory = withoutCompactionTranscriptHint(
        payload.compressedHistory,
      ).map((content) => ({
        ...content,
        ...(content.parts ? { parts: [...content.parts] } : {}),
      }));
      const previous = this.activeBranchRecords.findLast(
        (record) => record.subtype === 'chat_compression',
      )?.systemPayload as ChatCompressionRecordPayload | undefined;
      const previousPrefix = previous?.summaryPrefixLength ?? 0;
      const summaryPrefixLength =
        payload.summaryPrefixLength ??
        (previous &&
        isDeepStrictEqual(
          compressedHistory.slice(0, previousPrefix),
          previous.compressedHistory.slice(0, previousPrefix),
        )
          ? previousPrefix
          : 0);
      const promptIds = compressedHistory.map(
        (content) => getApiHistoryPromptId(content) ?? null,
      );
      const directoryContextIndices = compressedHistory.flatMap(
        (content, index) =>
          isApiHistoryDirectoryContext(content) ? [index] : [],
      );
      const record: ChatRecord = {
        ...this.createBaseRecord('system'),
        type: 'system',
        subtype: 'chat_compression',
        systemPayload: {
          ...payload,
          compressedHistory,
          contextPrefixLength: getStartupContextLength(compressedHistory, {
            includeCompressed: true,
          }),
          summaryPrefixLength,
          ...(promptIds.some(Boolean) ? { promptIds } : {}),
          ...(directoryContextIndices.length
            ? { directoryContextIndices }
            : {}),
        },
      };

      this.appendRecord(record);
    } catch (error) {
      debugLogger.error('Error saving chat compression record:', error);
    }
  }

  /**
   * Records a UI telemetry event for replaying metrics on resume.
   *
   * 日本語
   * 再開時に計測値を再生するため、UI のテレメトリイベントを記録します。
   */
  recordUiTelemetryEvent(
    uiEvent:
      | UiEvent
      | RequestLifecycleRecord
      | ToolLifecycleRecord
      | HookLifecycleRecord,
  ): void {
    try {
      const record: ChatRecord = {
        ...this.createBaseRecord('system'),
        type: 'system',
        subtype: 'ui_telemetry',
        systemPayload: { uiEvent },
      };
      if (
        uiEvent['event.name'] === 'hook_lifecycle' &&
        uiEvent.sessionId !== record.sessionId
      )
        return;
      if (this.isDeletedTelemetry(record)) return;
      if (uiEvent['event.name'] === 'hook_lifecycle') {
        if (this.invalidatedHookExecutions.has(uiEvent.executionId)) return;
        if (
          !this.turnPromptIds.includes(uiEvent.promptId) &&
          !this.pendingHookTurnParents.has(uiEvent.promptId)
        ) {
          this.pendingHookTurnParents.set(
            uiEvent.promptId,
            record.parentUuid ?? null,
          );
        }
      }
      this.appendRecord(record);
    } catch (error) {
      debugLogger.error('Error saving ui telemetry record:', error);
    }
  }

  getRewindTurnIndex(promptId: string): number {
    const index = this.turnPromptIds.indexOf(promptId);
    return index === this.turnPromptIds.lastIndexOf(promptId) ? index : -1;
  }

  getRewindDaemonPromptId(promptId: string): string | undefined {
    const index = this.getRewindTurnIndex(promptId);
    const id = index < 0 ? undefined : this.turnDaemonPromptIds[index];
    return typeof id === 'string' && id.trim() ? id : undefined;
  }

  private isDeletedTelemetry(record: ChatRecord): boolean {
    const { promptId, callId } = telemetryRecordIdentity(record);
    return (
      (promptId !== undefined &&
        this.deletedTelemetryPromptIds.has(promptId)) ||
      (callId !== undefined && this.deletedTelemetryCallIds.has(callId))
    );
  }

  /**
   * Records a conversation rewind and re-roots the parentUuid chain.
   *
   * Sets `lastRecordUuid` back to the UUID that was current just before the
   * target user turn was recorded, then appends a rewind system record.
   * This makes all messages after that point sit on a dead branch in the
   * UUID tree, so `reconstructHistory()` will skip them on resume.
   *
   *
   * 日本語
   * 会話の巻き戻しを記録し、parentUuid の連鎖の起点を変えます。
   * lastRecordUuid を対象のユーザーターンを記録する直前の UUID へ戻し、巻き戻しのシステム記録を追記します。それ以降のメッセージは UUID のツリーの参照されない分岐へ移り、再開時に reconstructHistory() が除外します。
   * targetTurnIndex は記録処理のターンを 0 から数えた巻き戻し先です。UI に表示するターンやファイルのチェックポイントの位置とは別に解決します。0 ならそれまでのユーザーターンを一件も残さず、1 なら一件残します。payload は巻き戻しの記録に保存する追加メタデータです。survivingFileHistorySnapshots には巻き戻し後も保持する識別済みのチェックポイントの一式を渡します。対象ターンのチェックポイントがあればそれも含めます。
   * @param targetTurnIndex 0-based recorder turn index to rewind to, resolved
   *   independently of visible UI turns and retained file checkpoint positions.
   *   For example, 0 keeps no preceding recorded user turns, 1 keeps one, etc.
   * @param payload Additional metadata to persist with the rewind record.
   * @param survivingFileHistorySnapshots Complete identified checkpoint batch
   *   surviving the rewind, including the target turn's checkpoint when present.
   */
  rewindRecording(
    targetTurnIndex: number,
    payload: RewindRecordPayload,
    survivingFileHistorySnapshots?: FileHistorySnapshot[],
    sessionApprovalMode?: SessionApprovalModeRecordPayload,
  ): void {
    try {
      if (
        sessionApprovalMode &&
        isValidSessionApprovalModePayload(sessionApprovalMode)
      ) {
        this.currentSessionApprovalMode =
          normalizeSessionApprovalModePayload(sessionApprovalMode);
      }
      const removedPromptIds = new Set(
        this.turnPromptIds.slice(targetTurnIndex),
      );
      for (const previous of this.activeBranchRecords) {
        if (previous.subtype !== 'ui_telemetry') continue;
        const event = (
          previous.systemPayload as UiTelemetryRecordPayload | undefined
        )?.uiEvent;
        if (
          event?.['event.name'] === 'hook_lifecycle' &&
          removedPromptIds.has(event.promptId)
        ) {
          this.invalidatedHookExecutions.add(event.executionId);
        }
      }
      this.pendingHookTurnParents.clear();
      // Re-root: point back to the record just before the target user turn.
      //
      // 日本語
      // 対象のユーザーターンの直前の記録を指すように、起点を変更します。
      this.lastRecordUuid = this.turnParentUuids[targetTurnIndex] ?? null;
      this.advanceBranch();
      const projectionStart = Math.max(
        0,
        this.turnParentUuids.length - this.userDisplayTextsForTitle.length,
      );
      this.userDisplayTextsForTitle.splice(
        Math.max(0, targetTurnIndex - projectionStart),
      );
      // Trim future boundaries — they no longer exist in the active branch.
      //
      // 日本語
      // それより後の境界は現行の分岐に存在しなくなるため、切り詰めます。
      this.turnParentUuids = this.turnParentUuids.slice(0, targetTurnIndex);
      this.turnPromptIds = this.turnPromptIds.slice(0, targetTurnIndex);
      this.turnDaemonPromptIds = this.turnDaemonPromptIds.slice(
        0,
        targetTurnIndex,
      );
      // The previous attribution snapshot now sits on the abandoned
      // branch — clear the dedup key so the next snapshot lands on the
      // active branch and `/resume` can find it. Without this, a
      // post-rewind identical snapshot would be skipped and the rewound
      // session would lose all attribution state on restore.
      //
      // 日本語
      // 以前の作成元情報のスナップショットは、使わなくなった分岐に移ります。
      // 重複判定のキーを消し、次のスナップショットを現行の分岐に書いて
      // /resume で見つけられるようにします。
      // これをしないと巻き戻し後に同じスナップショットを飛ばし、
      // 巻き戻したセッションが復元時に作成元情報をすべて失います。
      this.lastAttributionSnapshotJson = undefined;
      const record: ChatRecord = {
        ...this.createBaseRecord('system'),
        type: 'system',
        subtype: 'rewind',
        systemPayload: payload,
      };

      this.appendRecord(record);

      // Last-wins session_model may now sit on the abandoned branch. Re-append
      // the live binding so cold restore still sees the model Config is on.
      //
      // 日本語
      // 最後に書いた session_model が、使わなくなった分岐に移った可能性があります。
      // 実行中のモデルの対応付けを再び追記し、再起動後の復元でも Config が使うモデルを読み取れるようにします。
      if (this.currentSessionModel) {
        this.appendRecord({
          ...this.createBaseRecord('system'),
          type: 'system',
          subtype: 'session_model',
          systemPayload: this.currentSessionModel,
        });
      }

      if (this.currentSessionApprovalMode) {
        this.appendRecord({
          ...this.createBaseRecord('system'),
          type: 'system',
          subtype: 'session_approval_mode',
          systemPayload: this.currentSessionApprovalMode,
        });
      }

      if (this.currentSessionWorkflowMode !== undefined) {
        this.appendRecord({
          ...this.createBaseRecord('system'),
          type: 'system',
          subtype: 'session_workflow_mode',
          systemPayload: { enabled: this.currentSessionWorkflowMode },
        });
      }

      // Re-record surviving file history snapshots on the active branch so
      // they are visible to reconstructHistory on resume.
      //
      // 日本語
      // 保持したファイル履歴のスナップショットを現行の分岐に記録し直し、
      // 再開時に reconstructHistory が参照できるようにします。
      if (survivingFileHistorySnapshots?.length) {
        this.recordFileHistorySnapshotBatch(survivingFileHistorySnapshots);
      }
    } catch (error) {
      debugLogger.error('Error saving rewind record:', error);
    }
  }

  /**
   * Rebuilds `turnParentUuids` from a reconstructed message list.
   *
   * Call this after resuming a session so that subsequent rewinds within
   * the resumed session have correct boundary data. Also updates
   * `lastRecordUuid` to the last record in the chain.
   *
   * 日本語
   * 再構築したメッセージ一覧から turnParentUuids を作り直します。
   * セッションの再開後に呼び、そのセッションでさらに巻き戻す際に正しい境界を使います。lastRecordUuid も連鎖の最後の記録の UUID へ更新します。
   */
  rebuildTurnBoundaries(messages: ChatRecord[]): void {
    this.resetExternalRecordIndex();
    this.clearPrefixUuidBloom();
    const turns = collectSessionTurnState(messages, this.getSessionId());
    this.turnParentUuids = turns.turnParentUuids;
    this.turnPromptIds = turns.turnPromptIds;
    this.turnDaemonPromptIds = turns.turnDaemonPromptIds;
    this.pendingHookTurnParents.clear();
    this.activeBranchRecords = [...messages];
    this.activeBranchBaseUuid = messages[0]?.parentUuid ?? null;
    this.advanceBranch();
    this.pendingBranchToolCalls = collectPendingBranchToolCalls(messages);

    // Ensure lastRecordUuid points to the end of the reconstructed chain.
    //
    // 日本語
    // lastRecordUuid が再構築した連鎖の末尾を指すようにします。
    if (messages.length > 0) {
      this.lastRecordUuid = messages[messages.length - 1].uuid;
      this.lastPersistedRecordUuid = this.lastRecordUuid;
    }
  }

  private lastUserPromptRecordedCallback?: (
    timestamp: string | undefined,
    sessionId: string,
  ) => void;

  setLastUserPromptRecordedCallback(
    callback:
      | ((timestamp: string | undefined, sessionId: string) => void)
      | undefined,
  ): void {
    this.lastUserPromptRecordedCallback = callback;
  }

  private notifyLastUserPromptRecorded(
    timestamp: string | undefined,
    sessionId: string,
  ): void {
    try {
      this.lastUserPromptRecordedCallback?.(timestamp, sessionId);
    } catch (error) {
      debugLogger.debug('Last user prompt listener failed:', error);
    }
  }

  /**
   * Observer invoked after a custom title record lands (manual or auto).
   * The ACP session layer registers here to push a live title notification
   * to connected daemon clients — without it, auto-generated titles are
   * only discoverable via the next session-list poll (generation runs in
   * this child process; the daemon bridge never sees it happen).
   *
   * 日本語
   * 手動または自動のカスタムタイトルを記録した後に呼ぶ監視処理です。ACP のセッション層が登録し、接続中のデーモンクライアントへタイトルの変更をリアルタイムに送ります。タイトル生成は子プロセス内で行い、デーモンの取り次ぎはその実行を観測しません。通知がなければ、次にセッション一覧を確認するまで自動生成したタイトルが分かりません。
   */
  private titleRecordedCallback?: (
    customTitle: string,
    titleSource: TitleSource,
    sessionId: string,
  ) => void;

  setTitleRecordedCallback(
    callback:
      | ((
          customTitle: string,
          titleSource: TitleSource,
          sessionId: string,
        ) => void)
      | undefined,
  ): void {
    this.titleRecordedCallback = callback;
  }

  /**
   * Returns the currently registered title-recorded callback.
   * Used to chain callbacks (e.g., when a UI component needs to observe
   * title changes without replacing an existing ACP notification callback).
   *
   * 日本語
   * 現在登録されているタイトル記録後のコールバックを返します。複数のコールバックを順につなぐ場合に使います。たとえば UI が、既存の ACP への通知を保持しながらタイトルの変更を監視できます。
   */
  getTitleRecordedCallback():
    | ((
        customTitle: string,
        titleSource: TitleSource,
        sessionId: string,
      ) => void)
    | undefined {
    return this.titleRecordedCallback;
  }

  /**
   * Durably records an explicit custom title for the session. Explicit title
   * requests take priority over the best-effort background auto-title task.
   *
   *
   * 日本語
   * 明示的に指定されたセッションのカスタムタイトルを永続化します。この要求はバックグラウンドで行う自動生成より優先します。
   * customTitle はタイトルのテキストです。titleSource はタイトルの出所で、既存の /rename の呼び出しと同じ動作になるよう既定で 'manual' を使います。書き込んだら true、入出力に失敗したら false を返します。
   * @param customTitle The title text.
   * @param titleSource Where the title came from — defaults to `'manual'`
   *   so existing `/rename` call sites keep their behavior unchanged.
   * @returns true once the record is written, false on any I/O failure.
   */
  async recordCustomTitle(
    customTitle: string,
    titleSource: TitleSource = 'manual',
  ): Promise<boolean> {
    return this.persistExplicitTitle(customTitle, titleSource);
  }

  async recordInitialTitle(customTitle: string): Promise<boolean> {
    if (this.currentCustomTitle || this.pendingTitleWrites > 0) return false;
    const onDisk = this.config
      .getSessionService()
      .getSessionTitleInfo(this.getSessionId());
    if (onDisk.title) return false;
    // The daemon publishes after checking for a concurrent manual rename.
    //
    // 日本語
    // デーモンは手動の名前変更が並行して発生しなかったか確認した後で公開します。
    return this.persistExplicitTitle(customTitle, 'auto', false);
  }

  private async persistExplicitTitle(
    customTitle: string,
    titleSource: TitleSource,
    notify = true,
  ): Promise<boolean> {
    this.pendingExplicitTitleWrites++;
    this.autoTitleController?.abort();
    try {
      return await this.persistCustomTitle(customTitle, titleSource, notify);
    } finally {
      this.pendingExplicitTitleWrites--;
    }
  }

  private async persistCustomTitle(
    customTitle: string,
    titleSource: TitleSource,
    notify = true,
  ): Promise<boolean> {
    this.pendingTitleWrites++;
    let persisted = false;
    try {
      const record: ChatRecord = {
        ...this.createBaseRecord('system'),
        type: 'system',
        subtype: 'custom_title',
        systemPayload: { customTitle, titleSource },
      };

      // A Managed log keeps a title as metadata that its projection does not
      // replay, so the title must not become the parent of the next record.
      //
      // 日本語
      // Managed ログではタイトルは読み取り時の変換で再生しないメタデータです。
      // そのため、次の記録の親をタイトルにしてはいけません。
      await this.appendRecordStrict(record, {
        updateActiveTail: !this.managedSink,
        afterWrite: (filePath) =>
          this.persistListTitle(customTitle, titleSource, filePath),
      });
      this.currentCustomTitle = customTitle;
      this.currentTitleSource = titleSource;
      if (notify) {
        try {
          this.titleRecordedCallback?.(
            customTitle,
            titleSource,
            record.sessionId,
          );
        } catch {
          // Observer errors must never break title recording.
          //
          // 日本語
          // 監視処理のエラーでタイトルの記録を失敗させてはいけません。
        }
      }
      persisted = true;
      return true;
    } catch (error) {
      if (error !== this.writeFailure) {
        debugLogger.error('Error saving custom title record:', error);
      }
      return false;
    } finally {
      this.pendingTitleWrites--;
      if (
        persisted &&
        this.pendingTitleWrites === 0 &&
        this.bytesSinceTitleAnchor >= METADATA_REANCHOR_BYTES &&
        !this.writeFailure
      ) {
        this.reanchorTitle();
      }
    }
  }

  /**
   * Records the session that spawned this one (a `create_sub_session` caller).
   * Appended as a system record near the start of the transcript so the parent
   * lineage persists with the session and survives a daemon restart (the
   * session list rehydrates it by scanning the transcript). Immutable — written
   * once when the sub-session is created.
   *
   *
   * 日本語
   * create_sub_session を呼んでこのセッションを起動した親の情報を記録します。会話記録の先頭付近にシステム記録として追記し、デーモンの再起動後も親子関係を保持します。セッション一覧は会話記録を走査して復元します。値は変わらず、子セッションの作成時に一度だけ書きます。
   * parentSessionId は起動したセッションの ID です。記録を永続化したら true、入出力に失敗したら false を返します。厳密な追記経路で書き込みを待ちます。完了を待たない appendRecord の失敗は後の flush() でしか分からず、この呼び出しの戻り値には使えないためです。
   * @param parentSessionId Id of the spawning session.
   * @returns true once the record is durably written, false on I/O error.
   *   AWAITS the write (via the strict append path) rather than the
   *   fire-and-forget `appendRecord`, whose failure is only observable through
   *   a later `flush()` and cannot determine this call's return value.
   */
  async recordParentSession(parentSessionId: string): Promise<boolean> {
    // Idempotent: the lineage is immutable and written once. A bridge retry
    // (the write succeeded but its response was lost) must not append a second
    // record — the session would then carry two `parent_session` entries.
    //
    // 日本語
    // 親子関係は変わらないので、同じ操作を繰り返しても一度だけ書きます。
    // 書き込みには成功したが応答が失われ、取り次ぎが再試行しても、
    // 同じセッションへ二つ目の parent_session を追記してはいけません。
    if (this.currentParentSessionId === parentSessionId) return true;
    try {
      const record: ChatRecord = {
        ...this.createBaseRecord('system'),
        type: 'system',
        subtype: 'parent_session',
        systemPayload: { parentSessionId },
      };
      await this.appendRecordStrict(record);
      this.currentParentSessionId = parentSessionId;
      return true;
    } catch (error) {
      if (error !== this.writeFailure) {
        debugLogger.error('Error saving parent session record:', error);
      }
      return false;
    }
  }

  /**
   * Persist the execution engine that owns this session. A failed write
   * rejects, so creation fails instead of continuing without a durable owner.
   * A session without chat recording has no recorder, so nothing is written.
   *
   * 日本語
   * このセッションを所有する実行エンジンを永続化します。書き込めなければ拒否し、永続化した所有元がないまま作成を続けません。チャットを記録しないセッションは記録処理がないため、何も書き込みません。
   */
  async recordExecutionEngine(engine: SessionExecutionEngine): Promise<void> {
    const systemPayload: SessionExecutionEnginePayload = { version: 1, engine };
    await this.appendRecordStrict({
      ...this.createBaseRecord('system'),
      type: 'system',
      subtype: 'session_execution_engine',
      systemPayload,
    });
  }

  /** Persist immutable creator attribution near the start of the transcript. （後から変わらない作成元の情報を、会話記録の先頭付近に永続化します。） */
  async recordSessionSource(
    sourceType: string,
    sourceId?: string,
  ): Promise<boolean> {
    if (this.currentSourceType !== undefined) {
      return (
        this.currentSourceType === sourceType &&
        this.currentSourceId === sourceId
      );
    }
    this.pendingSourceWrites++;
    let persisted = false;
    try {
      const record: ChatRecord = {
        ...this.createBaseRecord('system'),
        type: 'system',
        subtype: 'session_source',
        systemPayload: {
          sourceType,
          ...(sourceId !== undefined ? { sourceId } : {}),
        },
      };
      await this.appendRecordStrict(record);
      this.currentSourceType = sourceType;
      this.currentSourceId = sourceId;
      persisted = true;
      return true;
    } catch (error) {
      if (error !== this.writeFailure) {
        debugLogger.error('Error saving session source:', error);
      }
      return false;
    } finally {
      this.pendingSourceWrites--;
      if (
        persisted &&
        this.pendingSourceWrites === 0 &&
        this.bytesSinceSourceAnchor >= METADATA_REANCHOR_BYTES &&
        !this.writeFailure
      ) {
        this.reanchorSessionSource();
      }
    }
  }

  /** Persist the daemon session's current model so load/resume can restore it. （読み込みや再開時に復元できるよう、現在のデーモンセッションのモデルを永続化します。） */
  async recordSessionModel(
    payload: SessionModelRecordPayload,
  ): Promise<boolean> {
    if (!isValidSessionModelPayload(payload)) {
      return false;
    }
    const normalized = normalizeSessionModelPayload(payload);
    if (
      this.currentSessionModel &&
      sessionModelPayloadsEqual(this.currentSessionModel, normalized)
    ) {
      return true;
    }
    try {
      const record: ChatRecord = {
        ...this.createBaseRecord('system'),
        type: 'system',
        subtype: 'session_model',
        systemPayload: normalized,
      };
      // Assign before the awaited write so a rewind landing in the
      // pending-write window re-appends the new binding rather than the
      // stale one. Roll back on failure: ensureConversationFile can throw
      // before writeFailure latches, and a later identical call would
      // otherwise skip the write.
      //
      // 日本語
      // 書き込みを await する前に値を設定し、書き込み待ちの間に巻き戻した場合も、
      // 古い対応付けではなく新しい値を追記するようにします。
      // 失敗したら元に戻します。ensureConversationFile は writeFailure が設定される前に
      // 例外を投げる場合があり、戻さないと同じ値で後で呼び出したときに、
      // 書き込みを誤って省略します。
      const previous = this.currentSessionModel;
      this.currentSessionModel = normalized;
      try {
        await this.appendRecordStrict(record);
      } catch (error) {
        this.currentSessionModel = previous;
        throw error;
      }
      return true;
    } catch (error) {
      if (error !== this.writeFailure) {
        debugLogger.error('Error saving session model record:', error);
      }
      return false;
    }
  }

  restoreSessionWorkflowMode(enabled: boolean | undefined): void {
    this.currentSessionWorkflowMode = enabled;
  }

  getSessionWorkflowMode(): boolean | undefined {
    return this.currentSessionWorkflowMode;
  }

  async recordSessionWorkflowMode(enabled: boolean): Promise<void> {
    if (typeof enabled !== 'boolean') {
      throw new Error('Workflow mode must be a boolean');
    }
    // Even a no-op must validate that the recorder still owns a live writer.
    //
    // 日本語
    // 何も変更しない場合も、記録処理が稼働中の書き込み権を保持することを確認します。
    await this.assertCanStartTurn();
    if (this.currentSessionWorkflowMode === enabled) return;
    if (!this.writerLeaseRequired) this.ensureConversationFile();
    const record: ChatRecord = {
      ...this.createBaseRecord('system'),
      type: 'system',
      subtype: 'session_workflow_mode',
      systemPayload: { enabled },
    };
    const previous = this.currentSessionWorkflowMode;
    // A rewind queued during this append must re-anchor the same choice.
    //
    // 日本語
    // この追記の間にキューに入った巻き戻しでも、同じ選択を末尾に書き直します。
    this.currentSessionWorkflowMode = enabled;
    try {
      await this.appendRecordStrict(record);
    } catch (error) {
      this.currentSessionWorkflowMode = previous;
      throw error;
    }
  }

  /** Persist the daemon session's approval state so load/resume can restore it. （読み込みや再開時に復元できるよう、デーモンセッションの承認状態を永続化します。） */
  async recordSessionApprovalMode(
    payload: SessionApprovalModeRecordPayload,
  ): Promise<boolean> {
    if (!isValidSessionApprovalModePayload(payload)) {
      return false;
    }
    const normalized = normalizeSessionApprovalModePayload(payload);
    if (
      this.currentSessionApprovalMode &&
      sessionApprovalModePayloadsEqual(
        this.currentSessionApprovalMode,
        normalized,
      )
    ) {
      return true;
    }
    try {
      const record: ChatRecord = {
        ...this.createBaseRecord('system'),
        type: 'system',
        subtype: 'session_approval_mode',
        systemPayload: normalized,
      };
      this.currentSessionApprovalMode = normalized;
      try {
        await this.appendRecordStrict(record);
      } catch (error) {
        // A newer mode may already be queued, so only invalidate deduplication.
        //
        // 日本語
        // より新しいモードがすでにキューにある可能性があるため、重複判定の情報だけを無効にします。
        this.currentSessionApprovalMode = undefined;
        throw error;
      }
      return true;
    } catch (error) {
      if (error !== this.writeFailure) {
        debugLogger.error('Error saving session approval mode record:', error);
      }
      return false;
    }
  }

  /**
   * Finalizes the current session by re-appending cached metadata to EOF, but
   * only after this recorder has appended non-title content since the last
   * title anchor. Pure load/resume must remain read-only so session lists do
   * not treat restored sessions as newly active. A Managed session re-appends
   * it only once its log grew past the re-anchor threshold since the last
   * anchor, as after each record and on close; its activation writes to the
   * log on any resume, so there is no read-only resume to keep.
   *
   * Best-effort: errors are logged but never thrown.
   *
   * 日本語
   * キャッシュしたメタデータをファイル末尾に再び追記し、現在のセッションを終了します。追記するのは、この記録処理が最後のタイトル以降にタイトル以外の内容を書いた場合だけです。読み込みや再開だけを行ったセッションは読み取り専用に保ち、一覧で新しい操作があった扱いにしません。Managed セッションでは、各記録の後や終了時と同じく、最後に追記してからログが閾値を超えて伸びた場合だけ追記します。Managed の再開はアクティベーションによる書き込みを常に行うため、読み取り専用の再開はありません。
   * エラーはログに残し、例外は投げません。
   */
  finalize(): void {
    // Cancel any pending auto-title LLM call — the session is transitioning
    // (switch / shutdown) and the result is no longer useful. Without this,
    // a slow fast-model call could keep a socket open past the logical end
    // of the session.
    //
    // 日本語
    // 保留中の自動タイトルの LLM 呼び出しがあれば中止します。
    // セッションの切り替えやシャットダウンに進むため、結果がもう不要だからです。
    // 中止しなければ、高速モデルの呼び出しが遅い場合に、
    // 論理上のセッションが終わった後もソケットを開いたままにすることがあります。
    if (this.autoTitleController) {
      try {
        this.autoTitleController.abort();
      } catch {
        // best-effort
        //
        // 日本語
        // 失敗しても処理を続けます。
      }
    }
    // A pending explicit rename owns the next title anchor. Re-appending the
    // previous cached title behind it would make the JSONL tail revert after
    // the rename succeeds.
    //
    // 日本語
    // 保留中の明示的な名前変更が、次に末尾へ書くタイトルを決めます。
    // その後ろへキャッシュ中の古いタイトルを追記すると、
    // 名前の変更に成功しても JSONL の末尾が古いタイトルに戻ります。
    if (this.pendingExplicitTitleWrites > 0) {
      return;
    }
    if (!this.currentCustomTitle) {
      return;
    }
    if (this.managedSink) {
      // Re-anchored by the log's growth alone, which renewals add to while the
      // session is idle.
      //
      // 日本語
      // ログの増加量だけを基に、メタデータをもう一度末尾へ記録します。
      // セッションが待機中でも、アクティベーションの更新でログは増えます。
      this.countManagedLogGrowth(this.managedSink);
      if (this.bytesSinceTitleAnchor < METADATA_REANCHOR_BYTES) return;
    } else if (!this.hasNonTitleContentSinceTitleAnchor) {
      return;
    }
    try {
      const record: ChatRecord = {
        ...this.createBaseRecord('system'),
        type: 'system',
        subtype: 'custom_title',
        systemPayload: {
          customTitle: this.currentCustomTitle,
          ...(this.currentTitleSource
            ? { titleSource: this.currentTitleSource }
            : {}),
        },
      };
      // A Managed title is metadata the projection does not replay.
      //
      // 日本語
      // Managed のタイトルは、読み取り時の変換で再生しないメタデータです。
      this.appendRecord(
        record,
        this.managedSink ? { updateActiveTail: false } : undefined,
      );
    } catch (error) {
      debugLogger.error('Error finalizing session metadata:', error);
    }
  }

  /**
   * Records @-command metadata as a system record for UI reconstruction.
   *
   * 日本語
   * @ コマンドのメタデータをシステム記録として保存し、UI の再構築に使います。
   */
  recordAtCommand(payload: AtCommandRecordPayload): void {
    try {
      const record: ChatRecord = {
        ...this.createBaseRecord('system'),
        type: 'system',
        subtype: 'at_command',
        systemPayload: payload,
      };

      this.appendRecord(record);
    } catch (error) {
      debugLogger.error('Error saving @-command record:', error);
    }
  }

  /**
   * Records an attribution state snapshot for session persistence.
   * Called at the start of every non-retry turn so that a resumed session
   * sees the most recent state including edits made during the prior turn.
   *
   * Deduplicates identical successive writes: if the snapshot's JSON
   * form is byte-identical to the last one we wrote, skip the append.
   * Without this, sessions that touch many files would write a full
   * duplicate of the entire snapshot to the JSONL on every turn, even
   * when nothing changed — inflating session size and slowing /resume.
   *
   * Set the dedup key optimistically so synchronous identical calls (common
   * during a tool-driven turn) dedup correctly. A synchronous setup failure
   * rolls the key back; an async write failure permanently degrades this
   * recorder, so the current instance never retries it.
   *
   * 日本語
   * 作成元情報の状態のスナップショットをセッションへ永続化します。再試行以外の各ターンの開始時に呼ぶため、再開したセッションは前のターンでの編集を含む最新の状態を参照できます。
   * 同じ内容の連続した書き込みを省きます。スナップショットを JSON にした値が最後に書いた値とバイト単位で同じなら追記しません。この処理がなければ、多数のファイルを扱うセッションは変化がないターンにもスナップショット全体を JSONL へ複製し、セッションの容量が増えて /resume が遅くなります。
   * ツールを使うターンなどで同じ値を同期的に何度も呼ぶ場合も重複を排除できるよう、先に重複判定のキーを設定します。同期の準備処理が失敗すればキーを戻します。非同期の書き込みが失敗した場合は記録処理が以降も機能を制限するため、このインスタンスでは再試行しません。
   */
  recordAttributionSnapshot(snapshot: AttributionSnapshot): void {
    let json: string | undefined;
    try {
      this.cachedGitBranch = undefined;
      json = JSON.stringify(snapshot);
      if (json === this.lastAttributionSnapshotJson) {
        return;
      }
      const record: ChatRecord = {
        ...this.createBaseRecord('system'),
        type: 'system',
        subtype: 'attribution_snapshot',
        systemPayload: { snapshot },
      };

      this.lastAttributionSnapshotJson = json;
      this.appendRecord(record);
    } catch (error) {
      // Synchronous setup failures happen before an async write is queued and
      // do not degrade the recorder, so roll back the optimistic dedup key to
      // let the next identical snapshot retry.
      //
      // 日本語
      // 同期の準備処理の失敗は、非同期の書き込みをキューに入れる前に起きます。
      // 記録処理は続くので、先に設定した重複判定のキーを戻し、
      // 次に同じスナップショットが来たら再試行します。
      if (json !== undefined && this.lastAttributionSnapshotJson === json) {
        this.lastAttributionSnapshotJson = undefined;
      }
      debugLogger.error('Error saving attribution snapshot:', error);
    }
  }

  recordFileHistorySnapshot(snapshot: FileHistorySnapshot): void {
    try {
      this.appendSerializedFileHistorySnapshotBatch([
        serializeSnapshot(snapshot),
      ]);
    } catch (error) {
      debugLogger.error('Error saving file history snapshot:', error);
    }
  }

  recordFileHistorySnapshotBatch(snapshots: FileHistorySnapshot[]): void {
    if (snapshots.length === 0) return;
    try {
      const serialized = snapshots.map(serializeSnapshot);
      this.appendSerializedFileHistorySnapshotBatch(serialized);
    } catch (error) {
      debugLogger.error('Error saving file history snapshot batch:', error);
    }
  }

  async recordUserTextElements(
    payload: UserTextElementsRecordPayload,
  ): Promise<void> {
    const record: ChatRecord = {
      ...this.createBaseRecord('system'),
      type: 'system',
      subtype: 'user_text_elements',
      systemPayload: payload,
    };
    await this.appendRecordStrict(record);
  }

  /** A resumed attempt must supersede an old cancellation before model execution. （再開する試行は、モデルを実行する前に以前のキャンセルを置き換える必要があります。） */
  async recordTurnAttempt(
    promptId: string | undefined,
    daemonPromptId: string,
  ): Promise<void> {
    if (
      (promptId !== undefined &&
        (typeof promptId !== 'string' ||
          promptId.length === 0 ||
          promptId.length > TURN_RESULT_IDENTIFIER_MAX_CHARS)) ||
      typeof daemonPromptId !== 'string' ||
      daemonPromptId.length === 0 ||
      daemonPromptId.length > TURN_RESULT_IDENTIFIER_MAX_CHARS
    ) {
      throw new TypeError('Invalid turn attempt identity');
    }
    await this.appendRecordStrict({
      ...this.createBaseRecord('system'),
      subtype: 'turn_attempt',
      promptId,
      daemonPromptId,
    });
  }

  /**
   * Append the settled outcome of a turn. Best-effort by design: a
   * recording failure must never break turn settlement, so this uses the
   * non-strict append path (inactive/failed writers skip silently).
   *
   * 日本語
   * ターンの確定結果を追記します。記録の失敗でターンの確定を妨げないよう、厳密でない追記経路を使います。書き込み処理が無効か失敗済みなら、通知なしに省略します。
   */
  recordTurnResult(payload: TurnResultRecordPayload, promptId?: string): void {
    if (!isTurnResultRecordPayload(payload)) {
      debugLogger.error(
        'Skipping turn result record that violates the bounded contract:',
        payload,
      );
      return;
    }
    try {
      const record: ChatRecord = {
        ...this.createBaseRecord('system'),
        type: 'system',
        subtype: 'turn_result',
        ...(typeof promptId === 'string' &&
        promptId.length > 0 &&
        promptId.length <= TURN_RESULT_IDENTIFIER_MAX_CHARS
          ? { promptId }
          : {}),
        systemPayload: payload,
      };
      this.appendRecord(record);
    } catch (error) {
      debugLogger.error('Error recording turn result:', error);
    }
  }

  private appendSerializedFileHistorySnapshotBatch(
    snapshots: SerializedFileHistorySnapshot[],
  ): void {
    try {
      const record: ChatRecord = {
        ...this.createBaseRecord('system'),
        type: 'system',
        subtype: 'file_history_snapshot',
        systemPayload: { snapshots },
      };
      this.appendRecord(record);
    } catch (error) {
      debugLogger.error('Error saving file history snapshot batch:', error);
    }
  }

  async recordSessionArtifactEvent(
    payload: SessionArtifactEventRecordPayload,
  ): Promise<void> {
    const record: ChatRecord = {
      ...this.createBaseRecord('system'),
      type: 'system',
      subtype: 'session_artifact_event',
      systemPayload: payload,
    };
    await this.appendRecordStrict(record, { updateActiveTail: false });
    // Derived list cache, refreshed after the authoritative append. Older
    // records carry no count; the load-time seed covers those sessions.
    //
    // 日本語
    // 正式な記録を追記した後に更新する、一覧表示用のキャッシュです。
    // 古い記録には件数がないため、読み込み時の初期化で補います。
    if (payload.artifactCount !== undefined) {
      writeSessionArtifactSummarySidecar(
        this.artifactSummarySidecarPath(),
        payload.artifactCount,
      );
    }
  }

  async recordSessionArtifactSnapshot(
    payload: SessionArtifactSnapshotRecordPayload,
  ): Promise<void> {
    const record: ChatRecord = {
      ...this.createBaseRecord('system'),
      type: 'system',
      subtype: 'session_artifact_snapshot',
      systemPayload: payload,
    };
    await this.appendRecordStrict(record, { updateActiveTail: false });
    writeSessionArtifactSummarySidecar(
      this.artifactSummarySidecarPath(),
      payload.artifacts.length,
    );
  }
  /** Identifies the current active branch; changes when it is replaced. （現在有効な分岐を識別します。分岐を置き換えると変わります。） */
  getBranchGeneration(): number {
    return this.branchGeneration;
  }

  /** Cancels work tied to the current branch when that branch is replaced. （現在の分岐を置き換えたとき、その分岐に結び付く作業をキャンセルします。） */
  getBranchAbortSignal(): AbortSignal {
    return (this.branchCancellation ??= new AbortController()).signal;
  }

  private advanceBranch(): void {
    this.branchGeneration += 1;
    const previous = this.branchCancellation;
    this.branchCancellation = undefined;
    previous?.abort();
  }

  /**
   * One card's saved view state, beside the active tail. A save needs a
   * conversation record to hang from; without one it could not be read back.
   *
   * 日本語
   * 現行の末尾に付随する、一つのカードの保存済み表示状態です。会話の記録に結び付けて保存する必要があり、対応する記録がなければ読み戻せません。
   */
  async recordGeneratedUiState(
    payload: GeneratedUiStateRecordPayload,
    generation: number,
  ): Promise<void> {
    if (this.lastRecordUuid === null)
      throw new Error('There is no conversation to attach view state to');
    const record: ChatRecord = {
      ...this.createBaseRecord('system'),
      type: 'system',
      subtype: GENERATED_UI_STATE_SUBTYPE,
      systemPayload: payload,
    };
    await this.appendRecordStrict(record, {
      updateActiveTail: false,
      expectedBranchGeneration: generation,
    });
  }

  async recordSessionSourcesSnapshot(
    payload: SessionSourcesSnapshot,
  ): Promise<void> {
    const record: ChatRecord = {
      ...this.createBaseRecord('system'),
      type: 'system',
      subtype: 'session_sources_snapshot',
      systemPayload: payload,
    };
    await this.appendRecordStrict(record, { updateActiveTail: false });
  }
}
