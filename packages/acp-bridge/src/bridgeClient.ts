/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ACP（Agent Client Protocol）における「クライアント側」の実装
// BridgeClient を定義する。デーモン（qwen serve）が子プロセス `qwen --acp`（エージェント本体）と
// 通信するとき、エージェントからクライアントへ来る要求・通知をすべてここで受ける。
// - sessionUpdate: ストリーミング出力やツール呼び出しの進捗を EventBus へ流し、SSE 購読者へ配信する。
// - requestPermission: ツール実行の許可要求を PermissionMediator に渡し、HTTP からの投票結果を返す。
// - readTextFile / writeTextFile: エージェントのファイル読み書きをデーモン側の FS で代行する。
// - extMethod / extNotification: Qwen 独自拡張（mid-turn キュー、Goal ターン、スケジュールタスク、
//   チャネル配信、アーティファクト、サブセッション等）の要求・通知を振り分ける（demux）。
// 生成元: packages/acp-bridge/src/session-control-plane.ts（`new BridgeClient(...)`）。
// 関連: eventBus.ts（イベント配信）、permissionMediator.ts（権限投票）、bridgeTypes.ts（ワイヤ定数・型）。

import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import type {
  Client,
  ContentBlock,
  ReadTextFileRequest,
  ReadTextFileResponse,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionNotification,
  SessionUpdate,
  WriteTextFileRequest,
  WriteTextFileResponse,
} from '@agentclientprotocol/sdk';
import { RequestError } from '@agentclientprotocol/sdk';
import {
  APPROVAL_MODES,
  isValidCronTaskRoutingId,
  MAX_CRON_GATE_CHARS,
  MAX_CRON_TASK_ROUTING_ID_LENGTH,
  SESSION_PR_URL_MAX_LENGTH,
} from '@qwen-code/qwen-code-core';
import type { BridgeEvent, EventBus } from './eventBus.js';
// Wire constants shared with the child-side caller (`Session.ts`) and, for the
// SSE event type, the SDK validator + browser consumer — single sources of truth
// so a rename can't silently break the protocol.
//
// 日本語
// 子プロセス側の呼び出し元（`Session.ts`）と、SSE イベント種別については SDK のバリデータや
// ブラウザ側の利用者とも共有するワイヤ定数（通信プロトコル上の名前）。唯一の定義元（single source of truth）に
// しておくことで、名前変更が気づかないうちにプロトコルを壊すことを防ぐ。
import { MID_TURN_MESSAGE_INJECTED_EVENT } from './daemonEventTypes.js';
import {
  parseBackgroundNotificationTurn,
  ACTIVE_WORK_HEARTBEAT_VERSION,
  ACTIVE_WORK_HOLD_CATEGORIES,
  ACTIVE_WORK_MAX_SESSION_HOLDS,
  ACTIVE_WORK_MAX_SNAPSHOT_SESSIONS,
  ACTIVE_WORK_NOTIFICATION_METHOD,
  DAEMON_PERMISSION_CANCEL_REASON_META_KEY,
  MID_TURN_GOAL_HANDOFF_METHOD,
  MID_TURN_RECONCILIATION_RING_SIZE,
  MID_TURN_QUEUE_DRAIN_METHOD,
  TODO_STOP_GUARD_CONTINUATION_CLAIM_METHOD,
  type ActiveWorkHoldV1,
  type ActiveWorkSnapshotV1,
} from './bridgeTypes.js';
import type {
  BackgroundNotificationTurn,
  BridgeSessionState,
  BridgeWorkspaceGenerationNotificationEvent,
  BridgeGenerationNotificationEvent,
  BridgePendingInteraction,
  MidTurnQueueEntry,
  PendingPromptEntry,
} from './bridgeTypes.js';
import { SERVE_CONTROL_EXT_METHODS } from './status.js';
import {
  isWorkflowAncestorTrustResponse,
  parseWorkflowAncestorTrustRequest,
  WORKFLOW_ANCESTOR_TRUST_METHOD,
  type WorkflowAncestorTrustHandler,
} from './workflow-ancestor-trust.js';
import { isValidExternalToolGuardDenialReason } from './externalToolGuard.js';
import type {
  ChannelDeliveryErrorCode,
  ChannelDeliveryHandler,
  ChannelDeliveryHostResult,
  ChannelDeliveryInfo,
  ClientMcpMessageSender,
  CreateSubSessionHandler,
  CurrentSessionScheduledTaskCreateHandler,
  ExternalToolGuardHandler,
  LiveScreenContextCaptureHandler,
  LiveSpeakToUserHandler,
  LiveTaskToolRequestHandler,
  ResolveSubSessionWorkspaceHandler,
} from './bridgeOptions.js';

import {
  CHANNEL_DELIVERY_ERROR_CODES,
  LIVE_TASK_TOOL_NAMES,
  MAX_LIVE_SCREEN_CONTEXT_TEXT_CHARS,
  MAX_LIVE_SPEAK_TO_USER_MESSAGE_CHARS,
  MAX_SUB_SESSION_NAME_CHARS,
  MAX_SUB_SESSION_WORKSPACE_CHARS,
  MAX_SUB_SESSION_PROMPT_CHARS,
} from './bridgeOptions.js';
import type { BridgeFileSystem } from './bridgeFileSystem.js';
import { CANCEL_VOTE_SENTINEL } from './permissionMediator.js';
import {
  isScheduledTaskRunSource,
  parseSessionSource,
  SCHEDULED_TASK_RUN_SOURCE_TYPE,
} from './session-source.js';
import type { PermissionMediator } from './permission.js';
import type {
  PermissionRequestRecord,
  PermissionResolution,
} from './permission.js';
import { CancelSentinelCollisionError } from './bridgeErrors.js';
import { writeStderrLine } from './internal/stderrLine.js';
import type {
  SessionArtifactChange,
  SessionArtifactInput,
  SessionArtifactStore,
} from './sessionArtifacts.js';
import {
  isSessionAttachmentReference,
  SessionAttachmentReferenceError,
  withAttachmentDegradationMarker,
  type SessionAttachmentReference,
  type SessionAttachmentStore,
} from './sessionAttachments.js';

// 【補足】スケジュールタスク作成要求（子プロセスからの extMethod）で受け付ける入力の上限値。
// 子プロセスは信頼境界の外側として扱い、文字列長を必ず検証する。
const MAX_SCHEDULED_TASK_CRON_CHARS = 200;
const MAX_SCHEDULED_TASK_PROMPT_CHARS = 100_000;
/**
 * A per-run scheduled task prompt is the task's own prompt (already capped at
 * the same ceiling by the scheduled-task REST route) plus a short execution
 * context header. Allow that header on top of the ceiling so a task written at
 * the limit still dispatches.
 *
 * 日本語
 * 実行ごとのスケジュールタスク用プロンプトは、タスク自身のプロンプト（スケジュールタスクの REST ルートで
 * 既に同じ上限に制限済み）に短い実行コンテキストのヘッダーを付けたものになる。上限ちょうどで書かれた
 * タスクでも実行されるよう、上限に加えてそのヘッダー分の余裕を許容する。
 */
const SCHEDULED_TASK_RUN_CONTEXT_HEADROOM_CHARS = 1024;

/**
 * Validate a channel-wide active-work snapshot off the wire.
 *
 * Returns `undefined` for anything malformed so a bad report is ignored
 * outright: the daemon's cached copy then simply ages, which its freshness
 * grading already treats as untrustworthy. Partially applying a half-parsed
 * snapshot would be worse than applying none, because full-snapshot semantics
 * are what let a Session's absence mean "released".
 *
 * 日本語
 * ワイヤ（子プロセスからの通知）から受け取った、チャネル全体の「実行中の作業（active-work）」
 * スナップショットを検証する。
 *
 * 不正な形式のものはすべて `undefined` を返し、その報告は丸ごと無視する。そうするとデーモン側の
 * キャッシュは単に古くなっていき、その鮮度判定が既に「信頼できない」と扱ってくれる。中途半端に
 * 解析したスナップショットを部分適用するのは、何も適用しないより悪い。なぜなら「スナップショット全体」
 * という意味論があるからこそ、あるセッションが含まれていないこと＝「解放された（released）」と解釈できるため。
 * 【補足】検証内容: バージョン一致、seq が正の安全な整数、セッション数・hold 数の上限、
 * hold の category が既知の値か、など。1 つでも不正なら全体を捨てる（all-or-nothing）。
 */
function parseActiveWorkSnapshot(
  params: Record<string, unknown>,
): ActiveWorkSnapshotV1 | undefined {
  const seq = params['seq'];
  const sessions = params['sessions'];
  if (
    params['v'] !== ACTIVE_WORK_HEARTBEAT_VERSION ||
    typeof seq !== 'number' ||
    !Number.isSafeInteger(seq) ||
    seq <= 0 ||
    !Array.isArray(sessions) ||
    sessions.length > ACTIVE_WORK_MAX_SNAPSHOT_SESSIONS
  ) {
    return undefined;
  }
  const parsed: ActiveWorkSnapshotV1['sessions'] = [];
  for (const raw of sessions) {
    if (typeof raw !== 'object' || raw === null) return undefined;
    const entry = raw as Record<string, unknown>;
    const sessionId = entry['sessionId'];
    const holds = entry['holds'];
    if (
      typeof sessionId !== 'string' ||
      !Array.isArray(holds) ||
      holds.length > ACTIVE_WORK_MAX_SESSION_HOLDS
    ) {
      return undefined;
    }
    const finishedBackgroundTurnId = entry['finishedBackgroundTurnId'];
    if (
      finishedBackgroundTurnId !== undefined &&
      (typeof finishedBackgroundTurnId !== 'string' ||
        !finishedBackgroundTurnId ||
        finishedBackgroundTurnId.length > 256)
    )
      return undefined;
    const parsedHolds: ActiveWorkHoldV1[] = [];
    for (const rawHold of holds) {
      if (typeof rawHold !== 'object' || rawHold === null) return undefined;
      const hold = rawHold as Record<string, unknown>;
      const category = hold['category'];
      const id = hold['id'];
      if (
        typeof id !== 'string' ||
        typeof category !== 'string' ||
        !ACTIVE_WORK_HOLD_CATEGORIES.includes(
          category as ActiveWorkHoldV1['category'],
        )
      ) {
        return undefined;
      }
      parsedHolds.push({
        category: category as ActiveWorkHoldV1['category'],
        id,
      });
    }
    parsed.push({
      sessionId,
      holds: parsedHolds,
      ...(finishedBackgroundTurnId ? { finishedBackgroundTurnId } : {}),
      ...(typeof entry['hasRunningBackgroundTasks'] === 'boolean'
        ? { hasRunningBackgroundTasks: entry['hasRunningBackgroundTasks'] }
        : {}),
    });
  }
  return { v: ACTIVE_WORK_HEARTBEAT_VERSION, seq, sessions: parsed };
}

// Keep in sync with core `ToolNames.ARTIFACT`; acp-bridge avoids a runtime
// import from core for this hot demux path.
// core の `ToolNames.ARTIFACT` と同期させること。頻繁に通る振り分け（demux）経路のため、
// acp-bridge は core からの実行時 import を避けている。
const PUBLISH_ARTIFACT_TOOL_NAME = 'artifact';
const MAX_CHANNEL_DELIVERY_TEXT_CHARS = 100_000;
const MAX_CHANNEL_DELIVERY_FIELD_CHARS = 2048;
const MAX_CHANNEL_DELIVERY_ERROR_CHARS = 500;

/**
 * Duck-type check for `FsError` from `cli/src/serve/fs/errors.ts`.
 * FsError lives in `cli`, but this class lives in `acp-bridge` — a
 * direct import would invert the dependency. Uses `.name`-based duck
 * typing (same pattern as `mapDomainErrorToErrorKind` in status.ts).
 *
 * Without this: when the `BridgeFileSystem` adapter throws an
 * `FsError`, the ACP SDK's default RPC error path serializes only
 * `error.message` — the structured `kind` / `status` / `hint` are
 * lost. With this: the bridge catches FsError and rethrows as ACP
 * `RequestError(-32603, message, {errorKind, hint, status})` so the
 * agent's RPC client can branch on `data.errorKind`.
 *
 * 日本語
 * `cli/src/serve/fs/errors.ts` の `FsError` をダックタイピング（duck typing）で判定するための型。
 * FsError は `cli` パッケージにあるが、このクラスは `acp-bridge` にあるため、直接 import すると
 * 依存の向きが逆転してしまう。そこで `.name` を使ったダックタイピングで判定する
 * （status.ts の `mapDomainErrorToErrorKind` と同じパターン）。
 *
 * これが無いと: `BridgeFileSystem` アダプタが `FsError` を投げたとき、ACP SDK の既定の RPC エラー経路は
 * `error.message` しかシリアライズせず、構造化された `kind` / `status` / `hint` が失われる。
 * これがあると: ブリッジが FsError を捕捉して ACP の
 * `RequestError(-32603, message, {errorKind, hint, status})` として投げ直すので、
 * エージェント側の RPC クライアントは `data.errorKind` で分岐できる。
 * 【補足】Java と違い TypeScript の型は構造的（structural typing）なので、
 * クラスを import しなくても「形」が一致すれば同じ型として扱える。
 */
interface FsErrorShape {
  name: 'FsError';
  message: string;
  kind: string;
  status?: number;
  hint?: string;
}

// 【補足】`err is FsErrorShape` は型ガード（type predicate）。true を返した分岐内では
// err が FsErrorShape として型が絞り込まれる（Java のパターンマッチ instanceof に近い）。
function isFsErrorShape(err: unknown): err is FsErrorShape {
  return (
    err instanceof Error &&
    err.name === 'FsError' &&
    typeof (err as { kind?: unknown }).kind === 'string'
  );
}

// 【補足】既存セッションへのスケジュールタスク作成ハンドラ（cli 側）が投げるエラーの形。
// FsErrorShape と同じ理由で、クラスを import せず name・status・code でダックタイピング判定する。
interface ExistingSessionScheduledTaskCreateErrorShape {
  name: 'ExistingSessionScheduledTaskCreateError';
  message: string;
  status: number;
  code: string;
}

function isExistingSessionScheduledTaskCreateErrorShape(
  err: unknown,
): err is ExistingSessionScheduledTaskCreateErrorShape {
  if (!(err instanceof Error)) return false;
  const status = (err as Error & { status?: unknown }).status;
  const code = (err as Error & { code?: unknown }).code;
  return (
    err.name === 'ExistingSessionScheduledTaskCreateError' &&
    typeof status === 'number' &&
    Number.isFinite(status) &&
    typeof code === 'string' &&
    code.length > 0
  );
}

// 【補足】サブセッション作成時のワークスペース指定文字列の検証。空白のみ・長すぎる値・
// C0 制御文字（ログ注入などの原因になる）を含む値を拒否する。
function isSubSessionWorkspaceSelector(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    value.length <= MAX_SUB_SESSION_WORKSPACE_CHARS &&
    // eslint-disable-next-line no-control-regex -- rejecting C0 control chars
    !/[\x00-\x1f\x7f]/.test(value)
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// 【補足】外部ツールガード（ExternalToolGuardHandler: ツール実行前に外部が許可/拒否を判断する仕組み）
// の戻り値を厳密に正規化する。許される形は `{allowed: true}` か `{allowed: false, reason?}` のみで、
// 余計なキーや不正な reason があれば例外にする（子プロセスへ想定外のデータを返さないため）。
function normalizeExternalToolGuardResult(
  value: unknown,
): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new Error('External tool guard handler returned an invalid result.');
  }
  const keys = Object.keys(value);
  if (value['allowed'] === true && keys.length === 1 && keys[0] === 'allowed') {
    return { allowed: true };
  }
  if (
    value['allowed'] !== false ||
    keys.some((key) => key !== 'allowed' && key !== 'reason')
  ) {
    throw new Error('External tool guard handler returned an invalid result.');
  }
  if (!Object.hasOwn(value, 'reason')) return { allowed: false };
  const reason = value['reason'];
  if (!isValidExternalToolGuardDenialReason(reason)) {
    throw new Error('External tool guard handler returned an invalid result.');
  }
  return { allowed: false, reason };
}

// 【補足】チャネル配信（Slack 等の外部チャネルへのメッセージ送信）要求のフィールド検証ヘルパー群。
// 空でなく、長さ上限以内の文字列かを判定する。
function isBoundedChannelDeliveryString(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    value.length <= MAX_CHANNEL_DELIVERY_FIELD_CHARS
  );
}

function isChannelDeliveryTarget(
  value: unknown,
): value is ChannelDeliveryInfo['target'] {
  if (!isRecord(value)) return false;
  return (
    isBoundedChannelDeliveryString(value['channelName']) &&
    (value['type'] === 'user' || value['type'] === 'chat') &&
    isBoundedChannelDeliveryString(value['id']) &&
    Object.keys(value).every(
      (key) => key === 'channelName' || key === 'type' || key === 'id',
    )
  );
}

// 【補足】ホスト側の配信ハンドラが返した結果を、子プロセスへ返してよい形に正規化する。
// 失敗コードは既知のもの以外を 'channel_delivery_failed' に丸め、エラー文は長さを切り詰める。
function normalizeChannelDeliveryHostResult(
  value: ChannelDeliveryHostResult,
): ChannelDeliveryHostResult {
  if (value.status === 'delivered') return { status: 'delivered' };
  if (value.status === 'skipped') return { status: 'skipped' };
  const code = CHANNEL_DELIVERY_ERROR_CODES.has(value.code)
    ? value.code
    : 'channel_delivery_failed';
  const error =
    typeof value.error === 'string' && value.error.length > 0
      ? value.error.slice(0, MAX_CHANNEL_DELIVERY_ERROR_CHARS)
      : 'Channel delivery failed.';
  return { status: 'failed', code: code as ChannelDeliveryErrorCode, error };
}

// 【補足】ACP の権限要求の選択肢（options）を、ポーリング API 向けの
// BridgePendingInteraction の options 形式（optionId / label / kind）に変換する。
function pendingInteractionOptions(
  options: RequestPermissionRequest['options'],
): BridgePendingInteraction['options'] {
  return options.map((option) => ({
    optionId: String((option as { optionId?: unknown }).optionId ?? ''),
    ...(typeof (option as { name?: unknown }).name === 'string'
      ? { label: (option as { name: string }).name }
      : {}),
    ...(typeof (option as { kind?: unknown }).kind === 'string'
      ? { kind: (option as { kind: string }).kind }
      : {}),
  }));
}

// 【補足】ACP の requestPermission 要求から「保留中の人間とのやり取り（pending interaction）」を作る。
// - `_meta.qwenInteractionKind === 'user_question'` の場合は、ユーザーへの質問（AskUserQuestion 系）として
//   questions を取り出し、各質問に回答キー（インデックス）を付与する。
// - それ以外は通常のツール実行許可（permission）として、ツールの種類・タイトル・内容・入力を詰める。
// 結果は entry.pendingInteractions に保存され、HTTP クライアントがポーリングで取得できる。
function pendingInteractionFromRequest(
  requestId: string,
  params: RequestPermissionRequest,
): BridgePendingInteraction {
  const toolCall = params.toolCall as unknown as Record<string, unknown>;
  const meta = isRecord(toolCall['_meta']) ? toolCall['_meta'] : undefined;
  const rawInput = toolCall['rawInput'];
  const options = pendingInteractionOptions(
    Array.isArray(params.options) ? params.options : [],
  );
  const isUserQuestion = meta?.['qwenInteractionKind'] === 'user_question';

  if (isUserQuestion) {
    const rawQuestions = Array.isArray(meta?.['qwenQuestions'])
      ? meta['qwenQuestions']
      : isRecord(rawInput) && Array.isArray(rawInput['questions'])
        ? rawInput['questions']
        : [];
    return {
      requestId,
      kind: 'user_question',
      createdAt: new Date().toISOString(),
      ...(typeof toolCall['title'] === 'string'
        ? { title: toolCall['title'] }
        : {}),
      questions: rawQuestions.flatMap((question, index) =>
        isRecord(question) ? [{ ...question, answerKey: String(index) }] : [],
      ),
      options,
    };
  }

  return {
    requestId,
    kind: 'permission',
    createdAt: new Date().toISOString(),
    action: {
      ...(typeof toolCall['kind'] === 'string'
        ? { type: toolCall['kind'] }
        : {}),
      ...(typeof toolCall['title'] === 'string'
        ? { title: toolCall['title'] }
        : {}),
      ...(toolCall['content'] !== undefined
        ? { content: toolCall['content'] }
        : {}),
      ...(toolCall['locations'] !== undefined
        ? { locations: toolCall['locations'] }
        : {}),
      ...(rawInput !== undefined ? { input: rawInput } : {}),
    },
    options,
  };
}

// 【補足】要求の解析に失敗した場合の最小限の pending interaction（action は空）。
function fallbackPendingPermissionInteraction(
  requestId: string,
  options: RequestPermissionRequest['options'],
): BridgePendingInteraction {
  return {
    requestId,
    kind: 'permission',
    createdAt: new Date().toISOString(),
    action: {},
    options: pendingInteractionOptions(options),
  };
}

// 【補足】アーティファクト（セッション中に生成された成果物: ファイル・URL 等）の生データから、
// SessionArtifactInput の共通フィールドを取り出す。型の厳密な検証はストア側（sessionArtifacts.ts）で行う。
function artifactPayloadFields(
  artifact: Record<string, unknown>,
): SessionArtifactInput {
  return {
    title: artifact['title'] as string,
    kind: artifact['kind'] as SessionArtifactInput['kind'],
    storage: artifact['storage'] as SessionArtifactInput['storage'],
    description: artifact['description'] as string | undefined,
    workspacePath: artifact['workspacePath'] as string | undefined,
    managedId: artifact['managedId'] as string | undefined,
    url: artifact['url'] as string | undefined,
    mimeType: artifact['mimeType'] as string | undefined,
    sizeBytes: artifact['sizeBytes'] as number | undefined,
    metadata: artifact['metadata'] as SessionArtifactInput['metadata'],
    retention: artifact['retention'] as SessionArtifactInput['retention'],
    updateOnly: artifact['updateOnly'] as boolean | undefined,
  };
}

// 【補足】アーティファクト配列を上限件数（limit）まで取り出す。不正形式の要素や上限超過分は
// stderr にログを残して捨てる（1 回のツール結果で大量登録されるのを防ぐ）。
function extractCappedArtifactInputs(
  rawArtifacts: unknown[],
  limit: number,
  sessionId: string,
  source: 'tool' | 'hook',
  toInput: (artifact: Record<string, unknown>) => SessionArtifactInput,
): SessionArtifactInput[] {
  const artifacts: SessionArtifactInput[] = [];
  for (let index = 0; index < rawArtifacts.length; index++) {
    const artifact = rawArtifacts[index];
    if (!isRecord(artifact)) {
      writeStderrLine(
        `[artifacts] session=${sessionId} action=dropped reason=malformed source=${source} index=${index}`,
      );
      continue;
    }
    if (artifacts.length >= limit) {
      writeStderrLine(
        `[artifacts] session=${sessionId} action=dropped reason="artifact batch limit exceeded" source=${source} dropped=${rawArtifacts.length - index}`,
      );
      break;
    }
    artifacts.push(toInput(artifact));
  }
  return artifacts;
}

// 【補足】アーティファクト取り込み失敗時のエラー情報をログ向けに整形する（スタックは先頭 4 行のみ）。
function artifactIngestionErrorReason(error: unknown): unknown {
  if (!(error instanceof Error)) {
    return String(error);
  }
  return {
    name: error.name,
    message: error.message,
    stack: error.stack?.split('\n').slice(0, 4).join('\n'),
  };
}

// 【補足】ツール呼び出しが終了（completed / failed / cancelled）した `tool_call_update` の
// `_meta.artifacts` からアーティファクトを取り出す。どのツール呼び出しから生まれたかを
// toolCallId / toolName として付与する。
function extractSessionUpdateArtifacts(
  params: SessionNotification,
  updateMeta: Record<string, unknown> | undefined,
  limit: number,
  sessionId: string,
): SessionArtifactInput[] {
  const rawArtifacts = updateMeta?.['artifacts'];
  if (!Array.isArray(rawArtifacts)) {
    return [];
  }
  const update = params.update as {
    sessionUpdate?: unknown;
    status?: unknown;
    toolCallId?: unknown;
  };
  if (
    update.sessionUpdate !== 'tool_call_update' ||
    (update.status !== 'completed' &&
      update.status !== 'failed' &&
      update.status !== 'cancelled')
  ) {
    return [];
  }
  const toolCallId =
    typeof update.toolCallId === 'string' ? update.toolCallId : undefined;
  const toolName =
    typeof updateMeta?.['toolName'] === 'string'
      ? updateMeta['toolName']
      : undefined;
  return extractCappedArtifactInputs(
    rawArtifacts,
    limit,
    sessionId,
    'tool',
    (artifact) => ({
      ...artifactPayloadFields(artifact),
      source: 'tool' as const,
      toolCallId,
      toolName,
    }),
  );
}

// 【補足】SSE 購読者へ流す前に `_meta.artifacts` を取り除いた通知を作る。
// アーティファクトはストア経由で別イベントとして配信されるため、生データを二重に流さない。
function sanitizeSessionUpdateArtifacts(
  params: SessionNotification,
  updateMeta: Record<string, unknown> | undefined,
): SessionNotification {
  if (!Array.isArray(updateMeta?.['artifacts'])) {
    return params;
  }
  const sanitizedMeta = { ...updateMeta };
  delete sanitizedMeta['artifacts'];
  const update = {
    ...(params.update as Record<string, unknown>),
    _meta: sanitizedMeta,
  } as SessionNotification['update'];
  return {
    ...params,
    update,
  };
}

function isTrustedArtifactToolUpdate(
  params: SessionNotification,
  updateMeta: Record<string, unknown> | undefined,
): boolean {
  const update = params.update as {
    sessionUpdate?: unknown;
    status?: unknown;
  };
  // ToolCallEmitter stamps _meta.toolName from the actual tool invocation. The
  // artifact payload itself is never allowed to self-declare publisher trust.
  // ToolCallEmitter は実際のツール呼び出しから _meta.toolName を付与する。
  // アーティファクトのペイロード自身が「信頼された発行者である」と自己申告することは決して許さない。
  return (
    update.sessionUpdate === 'tool_call_update' &&
    update.status === 'completed' &&
    updateMeta?.['toolName'] === PUBLISH_ARTIFACT_TOOL_NAME
  );
}

/**
 * Rethrow an FsError as a structured ACP `RequestError` so the
 * agent's RPC client sees `data.errorKind` / `data.hint` /
 * `data.status` rather than just the human-readable message.
 * Non-FsError errors are rethrown unchanged — the default ACP
 * serialization is fine for unstructured errors.
 *
 * 日本語
 * FsError を構造化された ACP の `RequestError` として投げ直し、エージェント側の RPC クライアントが
 * 人間向けメッセージだけでなく `data.errorKind` / `data.hint` / `data.status` を受け取れるようにする。
 * FsError 以外のエラーはそのまま投げ直す（構造を持たないエラーは ACP 既定のシリアライズで十分）。
 * 【補足】戻り値型 `never` は「必ず例外を投げて正常には戻らない」ことを表す。
 * -32602 は JSON-RPC の Invalid params、-32603 は Internal error。
 */
function preserveFsErrorOverAcp(err: unknown): never {
  if (isFsErrorShape(err)) {
    const code = err.kind === 'parse_error' ? -32602 : -32603;
    throw new RequestError(code, err.message, {
      errorKind: err.kind,
      ...(err.hint !== undefined ? { hint: err.hint } : {}),
      ...(err.status !== undefined ? { status: err.status } : {}),
    });
  }
  throw err;
}

// 【補足】スケジュールタスク作成エラーを ACP の RequestError に変換して投げ直す。
// HTTP 相当の status が 500 以上ならサーバ内部エラー（-32603）、それ未満なら入力エラー（-32602）とする。
function preserveScheduledTaskCreateErrorOverAcp(err: unknown): never {
  if (isExistingSessionScheduledTaskCreateErrorShape(err)) {
    throw new RequestError(err.status >= 500 ? -32603 : -32602, err.message, {
      errorKind: err.code,
      status: err.status,
      hint: err.message,
    });
  }
  throw err;
}

/**
 * Translate the mediator's internal `PermissionResolution` to the
 * ACP-shaped `RequestPermissionResponse` the agent expects.
 * Voter-cancel, timeout, and session-closed all project to the same
 * `{outcome: 'cancelled'}` shape — the ACP wire frame doesn't
 * distinguish them. The audit log carries `decisionReason.type`
 * for forensic discrimination. The cancel reason also rides in
 * response `_meta` so the child can tell an unattended timeout
 * apart from a deliberate user cancel.
 *
 * 日本語
 * 仲介役（mediator）内部の `PermissionResolution` を、エージェントが期待する ACP 形式の
 * `RequestPermissionResponse` に変換する。投票によるキャンセル・タイムアウト・セッション終了は、
 * いずれも同じ `{outcome: 'cancelled'}` の形に投影される（ACP のワイヤフレームはこれらを区別しない）。
 * 監査ログには事後調査用に `decisionReason.type` が残る。キャンセル理由は応答の `_meta` にも載せるので、
 * 子プロセスは「誰も応答しなかったタイムアウト」と「ユーザーの意図的なキャンセル」を区別できる。
 */
function resolutionToAcpResponse(
  resolution: PermissionResolution,
): RequestPermissionResponse & Record<string, unknown> {
  if (resolution.kind === 'option') {
    return {
      outcome: { outcome: 'selected', optionId: resolution.optionId },
      ...(resolution.metadata ?? {}),
    };
  }
  return {
    outcome: { outcome: 'cancelled' },
    _meta: {
      [DAEMON_PERMISSION_CANCEL_REASON_META_KEY]: resolution.reason,
    },
  };
}

/**
 * Bounded buffering for ACP `extNotification` frames that arrive on
 * `BridgeClient` before the matching session has been registered in
 * `byId`. The bridge populates `byId` only AFTER `connection.newSession`
 * returns, but child initialization may fire notifications synchronously
 * before the response makes it back. Without buffering, those frames are
 * silently dropped.
 *
 * The triple bound (max sessions x max events per session x TTL)
 * caps worst-case heap retention even if a malicious / buggy child
 * spammed `extNotification` for sessionIds that never register:
 * 64 x 32 x ~200B = 400 KB total. TTL is generous (60s) so brief
 * scheduling pauses don't cause real warnings to be evicted.
 *
 * 日本語
 * 対応するセッションが `byId` に登録される前に `BridgeClient` へ届いた ACP の `extNotification`
 * フレームを、上限付きでバッファリングするための定数。ブリッジは `connection.newSession` が
 * 返った「後」でしか `byId` に登録しないが、子プロセスの初期化処理は応答が戻る前に同期的に通知を
 * 送ることがある。バッファしなければ、それらのフレームは黙って捨てられてしまう。
 *
 * 3 重の上限（最大セッション数 x セッションあたり最大イベント数 x TTL）により、悪意ある／バグのある
 * 子プロセスが登録されない sessionId 宛てに `extNotification` を大量送信しても、最悪時のヒープ保持量は
 * 64 x 32 x 約200B = 400 KB に抑えられる。TTL は余裕を持たせて 60 秒にしてあり、短いスケジューリングの
 * 停滞で本物の警告が追い出されないようにしている。
 */
const MAX_EARLY_EVENT_SESSIONS = 64;
const MAX_EARLY_EVENTS_PER_SESSION = 32;
// 【補足】MAX_SUGGESTION_LENGTH は早期バッファではなく、子から届く提案（suggestion）文字列の長さ上限。
const MAX_SUGGESTION_LENGTH = 500;
const EARLY_EVENT_TTL_MS = 60_000;

// Known approval-mode ids accepted on the in-session `current_mode_update`
// demux path. An id outside this set is dropped before it fans out to SSE
// clients / the SDK reducer. Exported so the bridge's reconcile and
// snapshot-seed paths apply the same enum backstop to agent-supplied mode ids.
// セッション内の `current_mode_update` 振り分け経路で受け付ける、既知の承認モード（approval mode）ID。
// この集合に無い ID は、SSE クライアントや SDK の reducer へ配信される前に破棄される。
// ブリッジの再調整（reconcile）経路やスナップショット初期化経路でも、エージェントが送ってきた
// モード ID に同じ列挙値チェックを適用できるよう export している。
// 【補足】`ReadonlySet<string>` は変更メソッドを持たない読み取り専用ビュー型（Java の
// Collections.unmodifiableSet に近いが、制約はコンパイル時のみ）。
export const KNOWN_APPROVAL_MODES: ReadonlySet<string> = new Set(
  APPROVAL_MODES,
);

/**
 * Human-readable label for a `fs.Stats` object's kind, used in the
 * `readTextFile` "not a regular file" rejection message (BX8YO).
 * Sockets, pipes, char-devices etc. all report `size: 0` but stream
 * unbounded data; the operator wants to know which one they hit so
 * the path-mistake is obvious.
 *
 * 日本語
 * `fs.Stats` オブジェクトの種類を人間が読めるラベルにする。`readTextFile` の
 * 「通常ファイルではない」拒否メッセージ（BX8YO）で使う。ソケット・パイプ・キャラクタデバイス等は
 * どれも `size: 0` を返すのに無制限のデータを流し続けるため、どれに当たったかを運用者に示し、
 * パス指定の誤りがすぐ分かるようにする。
 */
function describeStatKind(stats: import('node:fs').Stats): string {
  if (stats.isDirectory()) return 'directory';
  if (stats.isSymbolicLink()) return 'symlink';
  if (stats.isCharacterDevice()) return 'character device';
  if (stats.isBlockDevice()) return 'block device';
  if (stats.isFIFO()) return 'named pipe (FIFO)';
  if (stats.isSocket()) return 'socket';
  return 'non-regular file';
}

/**
 * Extract the line range `[startLine, endLine)` (0-based) from a string
 * without allocating a per-line array. Equivalent to
 * `content.split('\n').slice(startLine, endLine).join('\n')` but
 * O(file size) string scan rather than O(file size) string + O(line
 * count) array. Matters for the partial-read path of `readTextFile`
 * where the limit is small and the file is large.
 *
 * 日本語
 * 文字列から行範囲 `[startLine, endLine)`（0 始まり、終端は含まない）を、行ごとの配列を確保せずに
 * 取り出す。`content.split('\n').slice(startLine, endLine).join('\n')` と同じ結果だが、
 * 文字列＋行数分の配列を作るのではなく、文字列を 1 回走査するだけで済む。`readTextFile` の
 * 部分読み込み経路（limit が小さくファイルが大きい場合）で効いてくる。
 */
function sliceLineRange(
  content: string,
  startLine: number,
  endLine: number | undefined,
): string {
  // Find the byte offset where line `startLine` begins.
  // 行 `startLine` が始まる位置（オフセット）を探す。
  // 【補足】JS の文字列インデックスは UTF-16 コード単位で数えるため、厳密には「バイト」ではない。
  let offset = 0;
  for (let i = 0; i < startLine; i++) {
    const nl = content.indexOf('\n', offset);
    if (nl === -1) return '';
    offset = nl + 1;
  }
  if (endLine === undefined) return content.slice(offset);
  // Walk `endLine - startLine` newlines forward to find the end byte.
  // 改行を `endLine - startLine` 個ぶん先へ進めて終端位置を求める。
  let end = offset;
  const want = endLine - startLine;
  for (let i = 0; i < want; i++) {
    const nl = content.indexOf('\n', end);
    if (nl === -1) return content.slice(offset);
    end = nl + 1;
  }
  // Trim the trailing `\n` so the slice mirrors `lines.slice(...).join('\n')`.
  // 末尾の `\n` を取り除き、`lines.slice(...).join('\n')` と同じ結果にする。
  return content.slice(offset, end > offset ? end - 1 : end);
}

/**
 * Minimal session-entry shape `BridgeClient` reads via its
 * `resolveEntry` callback. Defined here (rather than importing the
 * factory's richer `SessionEntry`) to keep the bridge package free of
 * daemon-host session-bookkeeping types: the factory's `SessionEntry`
 * structurally satisfies this interface, so no explicit conversion
 * is required.
 *
 * Only the fields declared on this narrowed interface cross the boundary:
 * `sessionId`, `events`,
 * `clientIds`, `suspendedWorkflowApprovalRefs`, `pendingPermissionIds`,
 * `pendingInteractions`, `activePromptId`,
 * `activePromptOriginatorClientId`. New fields
 * BridgeClient grows must be added here too (and the factory's
 * `SessionEntry` is required to provide them — TS enforces the
 * structural match at the callback signature).
 *
 * 日本語
 * `BridgeClient` が `resolveEntry` コールバック経由で読む、最小限のセッションエントリの形。
 * ファクトリ側のより豊富な `SessionEntry` を import せずここで定義しているのは、ブリッジパッケージを
 * デーモン側のセッション管理用の型から切り離すため。ファクトリの `SessionEntry` は構造的に
 * このインターフェースを満たすので、明示的な変換は不要。
 *
 * 境界を越えるのは、この絞り込んだインターフェースに宣言されたフィールドだけ:
 * `sessionId`、`events`、`clientIds`、`suspendedWorkflowApprovalRefs`、`pendingPermissionIds`、
 * `pendingInteractions`、`activePromptId`、`activePromptOriginatorClientId`。
 * BridgeClient が新しいフィールドを使うようになったら、ここにも追加すること（ファクトリの
 * `SessionEntry` もそれを提供する必要があり、コールバックのシグネチャで TS が構造一致を強制する）。
 * 【補足】実際には上記以外にも多くのフィールド（artifacts, midTurnMessageQueue 等）が宣言されている。
 * 実体は session-control-plane.ts の SessionEntry で、BridgeClient はこのビュー経由で状態を直接書き換える
 * （参照共有のミュータブルな状態なので、ここでの変更はデーモン全体に反映される）。
 */
export interface BridgeClientSessionEntry {
  sessionId: string;
  workspaceCwd: string;
  effectiveCwd: string;
  parentSessionId?: string;
  sourceType?: string;
  sourceId?: string;
  events: EventBus;
  restoreState?: BridgeSessionState;
  artifacts: SessionArtifactStore;
  artifactWorkspaceReady: boolean;
  prepareArtifactWorkspace?: () => Promise<void>;
  artifactWorkspacePreparation?: Promise<void>;
  deferredArtifactBatches: BridgeClientDeferredArtifactBatch[];
  deferredArtifactInputCount: number;
  attachments: SessionAttachmentStore;
  recordingDegraded: boolean;
  clientIds: ReadonlyMap<string, number>;
  suspendedWorkflowApprovalRefs?: ReadonlyMap<string, ReadonlySet<symbol>>;
  pendingPermissionIds: Set<string>;
  /** Pollable pending human interactions, keyed by permission request id. （ポーリングで取得できる保留中の人間とのやり取り。キーは権限要求 ID） */
  pendingInteractions: Map<string, BridgePendingInteraction>;
  /**
   * Mid-turn user messages queued by the browser, drained here when the ACP
   * child calls the `craft/drainMidTurnQueue` ext-method. Owned by the full
   * `SessionEntry` in `bridge.ts`; surfaced on this narrowed view so
   * `extMethod` can splice it. See `SessionEntry.midTurnMessageQueue`.
   *
   * 日本語
   * ブラウザがキューに積んだ「ターン途中（mid-turn）」のユーザーメッセージ。ACP 子プロセスが
   * `craft/drainMidTurnQueue` 拡張メソッドを呼んだときにここで取り出される。所有者は `bridge.ts` 側の
   * 完全な `SessionEntry` で、`extMethod` から splice できるようこの絞り込みビューにも公開している。
   * `SessionEntry.midTurnMessageQueue` を参照。
   */
  midTurnMessageQueue: MidTurnQueueEntry[];
  /**
   * Bounded ring of drained mid-turn message ids. Owned by the full
   * `SessionEntry` in `bridge.ts`; surfaced on this narrowed view so the
   * drain in `extMethod` can record what it handed to the child. See
   * `SessionEntry.settledMidTurnMessageIds`.
   *
   * 日本語
   * 取り出し済み（drained）の mid-turn メッセージ ID を保持する上限付きリングバッファ。所有者は
   * `bridge.ts` 側の完全な `SessionEntry` で、`extMethod` の取り出し処理が子プロセスへ渡したものを
   * 記録できるようこのビューにも公開している。`SessionEntry.settledMidTurnMessageIds` を参照。
   */
  settledMidTurnMessageIds: string[];
  /** Drains that took messages and have not answered the child yet. （メッセージを取り出したが、まだ子プロセスへ応答していない drain の数） */
  midTurnDrainsAnswering?: number;
  /** A send-now request held until those drains have answered. （それらの drain が応答し終えるまで保留される「今すぐ送信」要求） */
  sendNowAfterDrains?: () => void;
  /** Complete prompts waiting behind the currently running prompt. （実行中のプロンプトの後ろで待っている完全なプロンプト群） */
  pendingPromptList: PendingPromptEntry[];
  /** Tail of the session's prompt FIFO, including prompts not yet dispatched. （まだ送出していないものも含む、セッションのプロンプト FIFO の末尾 Promise） */
  promptQueue?: Promise<void>;
  /**
   * True while a child-driven Goal turn is running. Set by the
   * `_qwencode/start_turn` notification and cleared by the matching
   * `_qwencode/end_turn`; OR-ed into `hasActivePrompt` summaries so
   * live-state consumers (sidebar activity, daemon status) see Goal turns
   * that never cross the bridge's `session/prompt` RPC boundary.
   *
   * 日本語
   * 子プロセス主導の Goal ターンが実行中の間 true。`_qwencode/start_turn` 通知で立ち、
   * 対応する `_qwencode/end_turn` で下ろされる。`hasActivePrompt` の集計に OR されるので、
   * ライブ状態を見る側（サイドバーの稼働表示、デーモンのステータス）は、ブリッジの
   * `session/prompt` RPC 境界を通らない Goal ターンも認識できる。
   */
  goalTurnActive?: boolean;
  goalTurnId?: string;
  /** Goal preempted by an RPC prompt, still owed its terminal event. （RPC プロンプトに割り込まれた Goal ターン。まだ終了イベントを発行する必要がある） */
  retiringGoalTurnId?: string;
  backgroundTurn?: BackgroundNotificationTurn;
  /** Bridge prompt that owns the child Guard wait for this FIFO. （この FIFO について子プロセス側の Guard 待機を所有しているブリッジのプロンプト ID） */
  todoStopGuardAwaitingQueuedPromptOwnerPromptId?: string;
  /** True while a prompt is executing for this session. （このセッションでプロンプトが実行中の間 true） */
  promptActive?: boolean;
  /** Admitted id for the prompt currently executing on this session. （このセッションで現在実行中のプロンプトの受理済み ID） */
  activePromptId?: string;
  activePromptOriginatorClientId?: string;
  mcpAppCalls?: Map<string, { clientId: string; cancel: () => void }>;
  /**
   * True while the bridge drives a model roundtrip; the
   * `current_model_update` extNotification demux reads it to suppress
   * promotion during a bridge-driven change. Set on the full `SessionEntry`
   * in `bridge.ts`; surfaced here for the demux.
   *
   * 日本語
   * ブリッジがモデル変更の往復（roundtrip）を行っている間 true。`current_model_update` の
   * extNotification 振り分けがこれを読み、ブリッジ主導の変更中は昇格（promotion）を抑止する。
   * `bridge.ts` の完全な `SessionEntry` で設定され、振り分けのためにここへ公開されている。
   */
  modelRoundtripInFlight?: boolean;
  /** A2: mirrors `modelRoundtripInFlight` for approval-mode roundtrips. （A2: 承認モードの往復について `modelRoundtripInFlight` と同じ役割） */
  approvalModeRoundtripInFlight?: boolean;
  /**
   * Set while the session's channel is quarantined for a missing workspace
   * change that tightened permissions: permission requests are refused.
   *
   * 日本語
   * 権限を厳しくするワークスペース変更が反映されていないためにチャネルが隔離（quarantine）されている間に
   * 設定される。この間、権限要求は拒否される。
   */
  workspaceChangeFence?: number;
  closing?: boolean;
  cwdChangeEpoch?: number;
}

// 【補足】アーティファクト用ワークスペースの準備が整う前に届いたアーティファクトを、
// 後でまとめて登録するために保留しておくバッチ。turn はどのプロンプト由来かの情報。
export interface BridgeClientDeferredArtifactBatch {
  artifacts: SessionArtifactInput[];
  options?: Parameters<SessionArtifactStore['upsertMany']>[1];
  turn: Pick<BridgeEvent, 'promptId' | 'originatorClientId'>;
}

// 【補足】指定クライアントが「ワークフロー承認を受けられる状態」で接続しているかを判定する。
// clientIds は接続数（参照カウント）、suspendedWorkflowApprovalRefs は承認を一時停止中の参照集合で、
// 接続数が停止数を上回れば、少なくとも 1 つは承認可能な接続が残っているとみなす。
export function hasAvailableWorkflowApprovalClient(
  entry: Pick<
    BridgeClientSessionEntry,
    'clientIds' | 'suspendedWorkflowApprovalRefs'
  >,
  clientId: string,
): boolean {
  return (
    (entry.clientIds.get(clientId) ?? 0) >
    (entry.suspendedWorkflowApprovalRefs?.get(clientId)?.size ?? 0)
  );
}

// 【補足】sessionUpdate 通知を EventBus へ発行する前に準備した結果。
// frames: 発行するイベント群（id と v は EventBus 側で採番されるので Omit で除外）、
// artifacts: 取り込むアーティファクト、trustedPublisher: artifact ツール由来で信頼できるか、
// turn: どのプロンプト（ターン）に属するか。
interface PreparedSessionUpdateFrames {
  frames: Array<Omit<BridgeEvent, 'id' | 'v'>>;
  artifacts: SessionArtifactInput[];
  trustedPublisher: boolean;
  turn: Pick<BridgeEvent, 'promptId' | 'originatorClientId'>;
}

// 【補足】現在のターンのメタデータ（promptId / originatorClientId）を求める。
// 通常のプロンプトが実行中でなければバックグラウンド通知ターンの ID を使う。
// バックグラウンドターンには発信元クライアントが無いため originatorClientId は付けない。
// 条件付きスプレッド `...(cond ? {k} : {})` は「条件を満たすときだけプロパティを足す」TS/JS の定番表現。
function currentTurnMetadata(
  entry?: BridgeClientSessionEntry,
): Pick<BridgeEvent, 'promptId' | 'originatorClientId'> {
  const background = entry?.promptActive ? undefined : entry?.backgroundTurn;
  const promptId = background?.turnId ?? entry?.activePromptId;
  return {
    ...(promptId ? { promptId } : {}),
    ...(!background && entry?.activePromptOriginatorClientId
      ? { originatorClientId: entry.activePromptOriginatorClientId }
      : {}),
  };
}

// 【補足】指定の promptId が、このセッションで現在アクティブなターン（バックグラウンドターン含む）か判定する。
function ownsActivePrompt(
  entry: BridgeClientSessionEntry,
  promptId: string,
): boolean {
  return (
    entry.backgroundTurn?.turnId === promptId ||
    (entry.promptActive === true && entry.activePromptId === promptId)
  );
}

/**
 * Puts the messages a failed drain took back where they were, ahead of
 * anything queued while it was out.
 *
 * 日本語
 * 失敗した drain が取り出したメッセージを、元の位置（取り出し中に新しく積まれたものより前）に戻す。
 * 【補足】queuedBefore（取り出し前のキューの並び）を基準に順序を復元し、取り出し後に追加されたものは後ろに続ける。
 * splice でキュー配列をその場で（in-place）書き換えるので、同じ配列を参照している SessionEntry にも反映される。
 */
function requeueMidTurnMessages(
  queue: MidTurnQueueEntry[],
  queuedBefore: readonly MidTurnQueueEntry[],
  drained: readonly MidTurnQueueEntry[],
): void {
  const restored = new Set([...drained, ...queue]);
  const earlier = new Set(queuedBefore);
  queue.splice(
    0,
    queue.length,
    ...queuedBefore.filter((message) => restored.has(message)),
    ...queue.filter((message) => !earlier.has(message)),
  );
}

/** Removes and returns the queued messages that are not queue-only, in order. （queue-only ではないキュー済みメッセージを順序どおり取り除いて返す） */
function takeUserMidTurnMessages(
  queue: MidTurnQueueEntry[],
): MidTurnQueueEntry[] {
  const taken = queue.filter((message) => !message.queueOnly);
  if (taken.length > 0) {
    queue.splice(
      0,
      queue.length,
      ...queue.filter((message) => message.queueOnly),
    );
  }
  return taken;
}

// 【補足】Goal ターンの状態をクリアし、そのターンに紐づく保留中の権限要求をキャンセルする。
// end_turn 通知の処理や、RPC プロンプトによる割り込み時などに使われる。
export function clearGoalTurn(
  entry: Pick<
    BridgeClientSessionEntry,
    'sessionId' | 'goalTurnActive' | 'goalTurnId'
  >,
  mediator: Pick<PermissionMediator, 'cancelForPrompt'>,
): void {
  const turnId = entry.goalTurnId;
  entry.goalTurnActive = false;
  delete entry.goalTurnId;
  if (turnId) mediator.cancelForPrompt(entry.sessionId, turnId);
}

/**
 * Bridge `Client` implementation — the daemon's response surface for things
 * the agent asks the client (file reads/writes, permission prompts).
 *
 * Stage 1 behavior:
 *   - `requestPermission` publishes a `permission_request` event onto the
 *     session bus and awaits the first HTTP `POST /permission/:requestId`
 *     vote (first-responder wins). When the session is cancelled or the
 *     daemon shuts down, the pending promise resolves with
 *     `{ outcome: { outcome: 'cancelled' } }` per ACP spec.
 *   - `sessionUpdate` notifications publish onto the session's EventBus; SSE
 *     subscribers (`GET /session/:id/events`) drain it.
 *   - File reads/writes proxy to local fs (daemon and agent share the host).
 *
 * Stage 1 trust model: the spawned `qwen --acp` child runs as the same user
 * as the daemon, so the file-proxy methods do NOT enforce a workspace-cwd
 * sandbox. The agent could already read or write the same files via its
 * built-in tools (e.g. shell). Restricting the bridge here would be
 * theatre. Stage 4+ remote-sandbox deployments swap this `Client` for a
 * sandbox-aware variant.
 *
 * 日本語
 * ブリッジの `Client` 実装。エージェントがクライアントに依頼すること（ファイル読み書き、権限確認）に
 * デーモンが応答する窓口。
 *
 * Stage 1 の動作:
 *   - `requestPermission` はセッションのバスに `permission_request` イベントを発行し、最初に届いた
 *     HTTP の `POST /permission/:requestId` の投票を待つ（早い者勝ち）。セッションがキャンセルされたり
 *     デーモンが終了したりした場合、保留中の Promise は ACP 仕様どおり
 *     `{ outcome: { outcome: 'cancelled' } }` で解決される。
 *   - `sessionUpdate` 通知はセッションの EventBus に発行され、SSE 購読者
 *     （`GET /session/:id/events`）がそれを読み出す。
 *   - ファイル読み書きはローカル FS へ代理実行する（デーモンとエージェントは同じホストにいる）。
 *
 * Stage 1 の信頼モデル: 起動された `qwen --acp` 子プロセスはデーモンと同じユーザーで動くため、
 * ファイル代理メソッドはワークスペース cwd のサンドボックスを強制しない。エージェントは組み込みツール
 * （例: シェル）で既に同じファイルを読み書きできるので、ここで制限しても見せかけ（theatre）にすぎない。
 * Stage 4 以降のリモートサンドボックス構成では、この `Client` をサンドボックス対応版に差し替える。
 * 【補足】`implements Client` は ACP SDK の Client インターフェース（Java の interface 実装と同様）。
 * SDK の ClientSideConnection がこのオブジェクトのメソッドを JSON-RPC 受信時に呼び出す。
 */
export class BridgeClient implements Client {
  constructor(
    /**
     * Look up the `SessionEntry` for an ACP call. Stage 1.5 multi-
     * session on one channel means `BridgeClient` is shared across
     * many sessions, so we can't bind the entry in a closure — we
     * dispatch by the `sessionId` ACP includes in every per-session
     * notification / request. `undefined` sessionId is the fallback
     * for ACP calls that don't carry one (none expected on the
     * client surface as of this writing) and resolves to whatever
     * the channel's most-recent entry is — kept defensive to avoid
     * silent drops if ACP grows a no-sessionId call.
     *
     * 日本語
     * ACP 呼び出しに対応する `SessionEntry` を引く。Stage 1.5 では 1 つのチャネル上で複数セッションを
     * 扱うため `BridgeClient` は多数のセッションで共有され、クロージャでエントリを束縛できない。
     * そこで、ACP がセッション単位の通知・要求に必ず含める `sessionId` で振り分ける。
     * sessionId が `undefined` の場合は、sessionId を持たない ACP 呼び出し用のフォールバック
     * （執筆時点ではクライアント側に該当するものは無い）で、チャネルの最新エントリに解決される。
     * 将来 ACP に sessionId 無しの呼び出しが増えても黙って捨てないよう、防御的に残している。
     * 【補足】コンストラクタ引数に `private readonly` を付けると、その引数が同名の読み取り専用フィールドに
     * なる（TS の parameter properties。Java でフィールド宣言＋代入を書く手間を省く構文）。
     */
    private readonly resolveEntry: (
      sessionId?: string,
    ) => BridgeClientSessionEntry | undefined,
    // 【補足】セッション復元（load/restore）中で、まだ byId に登録されていないセッションの
    // EventBus を引くコールバック。復元中に届いた sessionUpdate を取りこぼさないために使う。
    private readonly resolvePendingRestoreEvents: (
      sessionId?: string,
    ) => EventBus | undefined,
    /** The multi-client permission coordinator. Owns ALL pending +
     * resolved permission state; this client just plumbs
     * `requestPermission` into `mediator.request` and forwards
     * the resolution to the agent. Strategy dispatch and audit/emit
     * fan-out live inside the mediator.
     *
     * 日本語
     * 複数クライアント間の権限調整役（permission coordinator）。保留中・解決済みの権限状態はすべて
     * これが所有する。このクライアントは `requestPermission` を `mediator.request` に繋ぎ、その解決結果を
     * エージェントへ転送するだけ。戦略（誰の投票を採用するか）の振り分けや、監査・イベント発行の展開は
     * mediator の内部にある。
     * 【補足】`Pick<T, K>` は型 T から K のプロパティだけを抜き出した型。必要なメソッドだけに依存を絞り、
     * テストでのモック作成を容易にしている。
     */
    private readonly mediator: Pick<
      PermissionMediator,
      'policy' | 'request' | 'cancelForPrompt' | 'cancelWorkflowApproval'
    >,
    /**
     * Bd1yh: wall-clock ms before `requestPermission` resolves as cancelled
     * if no client vote arrives. 0 = disabled. Forwarded directly to
     * `mediator.request`; the mediator owns the timer.
     *
     * 日本語
     * Bd1yh: クライアントからの投票が来ない場合に `requestPermission` がキャンセル扱いで解決されるまでの
     * 実時間（ミリ秒）。0 は無効。`mediator.request` にそのまま渡され、タイマーは mediator が持つ。
     */
    private readonly permissionTimeoutMs: number,
    /**
     * Bd1z5: per-session cap on in-flight permissions. New requests
     * past this cap resolve as cancelled with a stderr warning.
     * Infinity = disabled. The bridge keeps `entry.pendingPermissionIds`
     * as a fast cap-check index; the mediator is still the source of
     * truth for the pending registry.
     *
     * 日本語
     * Bd1z5: セッションごとの処理中（未解決）権限要求数の上限。上限を超えた新規要求は stderr に警告を出して
     * キャンセル扱いで解決される。Infinity は無効。ブリッジは上限チェック高速化のための索引として
     * `entry.pendingPermissionIds` を持つが、保留中レジストリの正本は引き続き mediator。
     */
    private readonly maxPendingPerSession: number,
    /**
     * Optional fs injection seam. When provided, `writeTextFile` /
     * `readTextFile` delegate to this implementation instead of running
     * the inline `fs.realpath` / `fs.writeFile` / `fs.readFile` proxy
     * below. Production `qwen serve` wires a serve-side adapter
     * wrapping `WorkspaceFileSystem` here so writes get the TOCTOU +
     * symlink + trust-gate + audit machinery the inline proxy lacks.
     * Omitted by tests + Mode A in-process consumers + channels / IDE
     * companion — preserves the inline proxy behavior.
     *
     * 日本語
     * 任意で差し込める FS 注入ポイント（injection seam）。指定された場合、`writeTextFile` /
     * `readTextFile` は下にあるインラインの `fs.realpath` / `fs.writeFile` / `fs.readFile` による代理実装では
     * なく、この実装に処理を委譲する。本番の `qwen serve` は `WorkspaceFileSystem` を包む serve 側アダプタを
     * ここに渡し、インライン実装には無い TOCTOU（チェックと使用の間の競合）対策・シンボリックリンク対策・
     * 信頼ゲート・監査の仕組みを書き込みに適用する。テスト、Mode A のインプロセス利用者、チャネル／IDE
     * コンパニオンでは省略され、インライン実装の挙動が保たれる。
     */
    private readonly fileSystem?: BridgeFileSystem,
    /**
     * §2.3 callback: centralised `model_switched` publish through the
     * bridge factory's cache-updating helper. The BridgeClient calls
     * this instead of inlining `entry.events.publish(...)` so the
     * cache update + generation bump stays atomic in one place.
     *
     * 日本語
     * §2.3 のコールバック: `model_switched` の発行を、ブリッジファクトリ側のキャッシュ更新ヘルパーに
     * 集約する。BridgeClient は `entry.events.publish(...)` を直接書く代わりにこれを呼ぶので、
     * キャッシュ更新と世代番号（generation）の繰り上げが 1 か所でまとめて（不可分に）行われる。
     */
    private readonly onModelPromoted?: (
      entry: BridgeClientSessionEntry,
      modelId: string,
      originatorClientId: string | undefined,
      subscriptionSignedOut?: boolean,
    ) => void,
    /**
     * §2.3 / A2 callback: centralised `approval_mode_changed` publish.
     * Called by the A2 `current_mode_update` demux when the agent
     * switches approval mode in-session (exit_plan_mode, ProceedAlways,
     * /mode). `previous` is read from the bridge state cache.
     * `planExecutionMode` is the validated non-Plan execution policy while
     * modeId is Plan; undefined outside Plan or when no valid policy is sent.
     *
     * 日本語
     * §2.3 / A2 のコールバック: `approval_mode_changed` の発行を集約する。エージェントがセッション内で
     * 承認モードを切り替えたとき（exit_plan_mode、ProceedAlways、/mode）に A2 の `current_mode_update`
     * 振り分けから呼ばれる。`previous`（変更前の値）はブリッジの状態キャッシュから読む。
     * `planExecutionMode` は、modeId が Plan のときの検証済みの非 Plan 実行ポリシー。Plan 以外の場合や
     * 有効なポリシーが送られなかった場合は undefined。
     */
    private readonly onModePromoted?: (
      entry: BridgeClientSessionEntry,
      modeId: string,
      originatorClientId: string | undefined,
      planExecutionMode?: string,
    ) => void,
    /**
     * Reverse tool channel (issue #5626, Phase 2). Resolves the
     * `sendSdkMcpMessage`-shaped sender for a client-hosted MCP server name so
     * the `qwen/control/client_mcp/message` ext-method (child → parent) can
     * deliver a JSON-RPC frame to the extension and return the response.
     * Omitted by tests / Mode A consumers — the method then rejects with
     * `methodNotFound` (no client-hosted server can exist without it).
     *
     * 日本語
     * 逆方向のツールチャネル（issue #5626, Phase 2）。クライアント側でホストされる MCP サーバー名から、
     * `sendSdkMcpMessage` 形式の送信関数を解決する。これにより `qwen/control/client_mcp/message`
     * 拡張メソッド（子 → 親）が JSON-RPC フレームを拡張機能へ届け、その応答を返せる。
     * テスト / Mode A の利用者では省略され、その場合メソッドは `methodNotFound` で拒否する
     * （これが無ければクライアントホストのサーバーは存在し得ない）。
     */
    private readonly clientMcpSender?: ClientMcpMessageSender,
    // 【補足】このチャネル（BridgeClient）が当該セッションを所有しているかの判定。
    // 他チャネルへ移ったセッション宛ての通知を誤って配信しないために使う。既定値は常に true。
    private readonly ownsSession: (sessionId: string) => boolean = () => true,
    /**
     * Optional daemon token-usage hook. Called once per model round with the
     * per-round input/output token increments read from
     * `agent_message_chunk._meta.usage` at {@link sessionUpdate} (the single
     * session/update fan-in). Wired only by the daemon host for the Daemon
     * Status token-burn chart; omitted by tests / Mode A in-process consumers.
     * `apiErrors` / `apiRetries` are the per-round model-API-error and
     * automatic-retry increments riding the same `_meta` frame (0 when the
     * round had none), for the daemon's model-API-health charts.
     *
     * 日本語
     * 任意のデーモン用トークン使用量フック。モデルの 1 ラウンドごとに 1 回、{@link sessionUpdate}
     * （session/update が集まる唯一の入口）で `agent_message_chunk._meta.usage` から読んだ
     * ラウンドあたりの入力／出力トークン増分を引数に呼ばれる。デーモンのステータス画面の
     * トークン消費グラフ用にデーモンホストだけが渡し、テストや Mode A のインプロセス利用者では省略される。
     * `apiErrors` / `apiRetries` は同じ `_meta` フレームに載る、ラウンドあたりのモデル API エラー数と
     * 自動リトライ数の増分（無ければ 0）で、デーモンのモデル API 健全性グラフに使われる。
     */
    private readonly onTokenUsage?: (
      inputTokens: number,
      outputTokens: number,
      durationMs?: number,
      apiErrors?: number,
      apiRetries?: number,
    ) => void,
    /**
     * Daemon-host seam for the `create_sub_session` tool. Invoked from the
     * `extMethod` dispatch (a child→daemon REQUEST, so it returns a Promise the
     * child awaits) with the prompt, completion mode, and optional model/name;
     * the host spawns a sub-session and, for `'first-turn'`, returns its result.
     * Omitted by tests / Mode A / non-daemon — the method then reports
     * `methodNotFound` and the tool surfaces itself as daemon-only.
     *
     * 日本語
     * `create_sub_session` ツールのためのデーモンホスト側の注入ポイント。`extMethod` の振り分けから
     * 呼ばれる（子 → デーモンの「要求」なので、子が await する Promise を返す）。プロンプト、完了モード、
     * 任意のモデル／名前を受け取り、ホストはサブセッションを起動し、`'first-turn'` の場合はその結果を返す。
     * テスト / Mode A / 非デーモン環境では省略され、その場合メソッドは `methodNotFound` を返し、
     * ツール側は「デーモン専用」と表示する。
     */
    private readonly onCreateSubSession?: CreateSubSessionHandler,
    /** Request-scoped generation events are routed to a private bridge queue,
     * never to the session EventBus. （日本語: 要求単位の生成（generation）イベントはブリッジ専用のキューへ送られ、セッションの EventBus には決して流れない） */
    private readonly onGenerationEvent?: (
      sessionId: string,
      event: BridgeGenerationNotificationEvent,
    ) => void,
    /** Workspace generation events are session-less and routed to a
     * private bridge queue keyed by requestId. （日本語: ワークスペースの生成イベントはセッションに属さず、requestId をキーとするブリッジ専用キューへ送られる） */
    private readonly onWorkspaceGenerationEvent?: (
      event: BridgeWorkspaceGenerationNotificationEvent,
    ) => void,
    private readonly onChannelDelivery?: ChannelDeliveryHandler,
    /** Permits pre-registration client-MCP discovery without trusting its id. （セッション登録前でも、その ID を信頼せずにクライアント MCP の探索を許可する） */
    private readonly hasSessionSpawnInFlight: () => boolean = () => false,
    // 【補足】Live（音声・画面共有などのリアルタイム対話）機能のハンドラ取得関数群。
    // 後から差し替えられるよう、値ではなく「取得する関数」として受け取る。
    private readonly getLiveScreenContextCaptureHandler: () =>
      | LiveScreenContextCaptureHandler
      | undefined = () => undefined,
    private readonly getLiveTaskToolRequestHandler: () =>
      | LiveTaskToolRequestHandler
      | undefined = () => undefined,
    private readonly getLiveSpeakToUserHandler: () =>
      | LiveSpeakToUserHandler
      | undefined = () => undefined,
    /**
     * Managed tool guard hosted by the daemon. Kept after the Live handlers so
     * existing direct BridgeClient constructors remain source-compatible.
     *
     * 日本語
     * デーモンがホストする管理型ツールガード。既存の BridgeClient の直接コンストラクタ呼び出しとの
     * ソース互換性を保つため、Live 系ハンドラの後ろに置いている。
     * 【補足】位置引数（positional）なので、新しい引数は末尾に追加する方針になっている。
     */
    private readonly externalToolGuard?: ExternalToolGuardHandler,
    // 【補足】子プロセスから届いた active-work スナップショット（parseActiveWorkSnapshot で検証済み）を
    // デーモンへ渡すコールバック。アイドル判定やシャットダウン可否の判断材料になる。
    private readonly onActiveWork?: (snapshot: ActiveWorkSnapshotV1) => void,
    /**
     * Catalog-clock mark forwarded from the bridge factory. Invoked when a
     * child-side notification changes persisted catalog metadata the bridge
     * never sees directly (currently: automatic title updates). Trailing and
     * optional so existing direct constructors stay source-compatible.
     *
     * 日本語
     * ブリッジファクトリから転送されるカタログ時計（catalog-clock）の更新通知。ブリッジが直接は見ない、
     * 永続化されたカタログのメタデータを子プロセス側の通知が変更したときに呼ばれる（現在は自動タイトル更新のみ）。
     * 既存の直接コンストラクタ呼び出しとのソース互換性のため、末尾かつ任意引数にしている。
     */
    private readonly onSessionCatalogChanged?: () => void,
    /**
     * Invoked after a child-driven Goal or background turn ends. The
     * bridge settles whatever the ending turn's last mid-turn drain missed —
     * a Goal turn owns no prompt slot, so its terminal is the only signal.
     * Trailing and optional so existing direct constructors stay
     * source-compatible.
     *
     * 日本語
     * 子プロセス主導の Goal ターンまたはバックグラウンドターンが終了した後に呼ばれる。ブリッジは、
     * 終了したターンの最後の mid-turn drain が取りこぼしたものを確定（settle）させる。Goal ターンは
     * プロンプトの枠（slot）を持たないため、その終了通知が唯一の合図となる。
     * 既存の直接コンストラクタ呼び出しとのソース互換性のため、末尾かつ任意引数にしている。
     */
    private readonly onAutomaticTurnEnded?: (sessionId: string) => void,
    private readonly onCreateCurrentSessionScheduledTask?: CurrentSessionScheduledTaskCreateHandler,
    // 【補足】子プロセスがバックグラウンド通知ターン（バックグラウンドタスク完了時などに自動で始まるターン）を
    // 開始したいときに呼ばれる。Promise<boolean> で開始可否を返す。
    private readonly onBackgroundTurnStart?: (
      sessionId: string,
      turn: BackgroundNotificationTurn,
      afterPromptId?: string,
    ) => Promise<boolean>,
    /** Invoked after the child reports that it started a Goal turn. （子プロセスが Goal ターンを開始したと報告した後に呼ばれる） */
    private readonly onGoalTurnStart?: (sessionId: string) => void,
    private readonly onWorkflowAncestorTrust?: WorkflowAncestorTrustHandler,
    private readonly onLastUserPromptRecorded?: (
      entry: BridgeClientSessionEntry,
      timestamp: string | undefined,
    ) => Promise<void>,
    private readonly onResolveSubSessionWorkspace?: ResolveSubSessionWorkspaceHandler,
  ) {}

  // 【補足】ACP `session/request_permission` の受け口。エージェントがツール実行（ファイル編集・シェル等）の
  // 許可を求めたときに SDK から呼ばれる。処理の流れ:
  //   1. セッション・MCP App 呼び出し・バックグラウンド／Goal ターンの整合性を検証し、不整合ならキャンセル応答。
  //   2. セッションごとの保留上限をチェック。
  //   3. エージェントが提示した選択肢 ID 集合を控え、`permission_request` イベントを SSE へ発行。
  //   4. pending interaction を登録し、mediator.request() で HTTP クライアントの投票（またはタイムアウト）を await。
  //   5. finally で保留索引から必ず削除し、結果を ACP 形式に変換して返す。
  async requestPermission(
    params: RequestPermissionRequest,
  ): Promise<RequestPermissionResponse> {
    const entry = this.resolveEntry(params.sessionId);
    if (!entry || entry.workspaceChangeFence !== undefined) {
      return { outcome: { outcome: 'cancelled' } };
    }

    // 【補足】MCP App（ブラウザ側 UI からのツール呼び出し）経由の要求なら、その呼び出しを開始した
    // クライアントを発信元とする。呼び出し ID が未登録またはツール呼び出し ID と一致しなければ拒否する（なりすまし対策）。
    const appCallId =
      typeof params._meta?.['mcpAppCallId'] === 'string'
        ? params._meta['mcpAppCallId']
        : undefined;
    const appClientId = appCallId
      ? entry.mcpAppCalls?.get(appCallId)?.clientId
      : undefined;
    if (
      appCallId &&
      (!appClientId || appCallId !== params.toolCall?.toolCallId)
    ) {
      return { outcome: { outcome: 'cancelled' } };
    }
    const backgroundWorkflowApproval =
      !appClientId &&
      params.toolCall?._meta?.['workflowApproval'] === true &&
      params.toolCall._meta?.['backgroundWorkflowApproval'] === true;
    const explicitBackgroundTurn = backgroundWorkflowApproval
      ? undefined
      : parseBackgroundNotificationTurn(params._meta?.['backgroundTurn']);
    if (
      explicitBackgroundTurn &&
      entry.backgroundTurn?.turnId !== explicitBackgroundTurn.turnId
    ) {
      return { outcome: { outcome: 'cancelled' } };
    }
    // 【補足】usesPrompt: この権限要求を「現在のプロンプト（ターン）」に紐づけるか。
    // MCP App 呼び出しやバックグラウンドワークフロー承認はターンの外側で発生するので紐づけない。
    // promptId は Goal ターン → バックグラウンドターン → 通常プロンプトの順で決まる。
    const usesPrompt = !appClientId && !backgroundWorkflowApproval;
    const goalTurnId = usesPrompt ? params._meta?.['goalTurnId'] : undefined;
    if (
      goalTurnId !== undefined &&
      (typeof goalTurnId !== 'string' || goalTurnId !== entry.goalTurnId)
    ) {
      return { outcome: { outcome: 'cancelled' } };
    }
    const backgroundTurn =
      usesPrompt && !goalTurnId
        ? (explicitBackgroundTurn ??
          (entry.promptActive ? undefined : entry.backgroundTurn))
        : undefined;
    const permissionPromptId = usesPrompt
      ? (goalTurnId ?? backgroundTurn?.turnId ?? entry.activePromptId)
      : undefined;
    let permissionOriginator =
      appClientId ??
      (usesPrompt && !backgroundTurn && !goalTurnId
        ? entry.activePromptOriginatorClientId
        : undefined);
    const workflowOriginatorClientId =
      params._meta?.['workflowOriginatorClientId'];
    if (
      backgroundWorkflowApproval &&
      typeof workflowOriginatorClientId === 'string'
    ) {
      if (
        this.mediator.policy === 'designated' &&
        !hasAvailableWorkflowApprovalClient(entry, workflowOriginatorClientId)
      ) {
        // No permission_request is published for this one, so leave a line
        // that tells it apart from an agent-side cancel. The client id comes
        // from request meta: quote it rather than print it raw.
        // この要求については permission_request を発行しないので、エージェント側のキャンセルと
        // 区別できるようログを 1 行残す。クライアント ID は要求のメタデータ由来なので、
        // そのまま出力せず JSON 文字列として引用する（ログ注入対策）。
        writeStderrLine(
          `qwen serve: session ${entry.sessionId} cancelled a background ` +
            `workflow approval: its launching client ` +
            `${JSON.stringify(workflowOriginatorClientId.slice(0, 64))} ` +
            `is not connected.`,
        );
        return resolutionToAcpResponse({
          kind: 'cancelled',
          reason: 'agent_cancelled',
        });
      }
      permissionOriginator = workflowOriginatorClientId;
    }
    // Reserve model permission capacity within the existing session cap.
    // 既存のセッション上限の中に、モデル（エージェント）由来の権限要求のための枠を確保しておく。
    // 【補足】MCP App 経由の要求は最大 8 件かつ「上限 - 1」までに制限し、モデル側の要求が締め出されないようにする。
    if (
      appClientId &&
      entry.pendingPermissionIds.size >=
        Math.min(8, Math.max(0, this.maxPendingPerSession - 1))
    ) {
      return { outcome: { outcome: 'cancelled' } };
    }

    // Bd1z5: per-session cap. Reject before issuing so we never
    // grow `pendingPermissionIds` past the limit.
    // Bd1z5: セッションごとの上限。発行前に拒否し、`pendingPermissionIds` が上限を超えて増えないようにする。
    if (entry.pendingPermissionIds.size >= this.maxPendingPerSession) {
      writeStderrLine(
        `qwen serve: session ${entry.sessionId} exceeded ` +
          `maxPendingPermissionsPerSession (${this.maxPendingPerSession}) — ` +
          `resolving new permission as cancelled.`,
      );
      return { outcome: { outcome: 'cancelled' } };
    }

    // BkwQI: snapshot the option-id set the agent is offering for
    // this prompt. The mediator validates the voter's `optionId`
    // against this set so a malicious client can't forge an option
    // (e.g. `ProceedAlways*`) the agent intentionally hid.
    // BkwQI: エージェントがこの確認で提示している選択肢 ID の集合を控えておく。mediator は投票者の
    // `optionId` をこの集合で検証するので、悪意あるクライアントがエージェントが意図的に隠した選択肢
    // （例: `ProceedAlways*`＝以後常に許可）を偽造できない。
    const options = Array.isArray(params.options) ? params.options : [];
    const allowedOptionIds = new Set(
      options.map((o: { optionId?: unknown }) => String(o.optionId ?? '')),
    );
    allowedOptionIds.delete('');

    // Pre-flight the cancel-vote sentinel collision BEFORE publishing
    // the `permission_request` SSE event. The mediator also checks
    // defensively at issue time, but if we publish first and the
    // mediator throws, SSE subscribers see an orphan event with no
    // resolution.
    // `permission_request` SSE イベントを発行する「前に」、キャンセル投票用の番兵値（sentinel）との
    // 衝突を事前チェックする。mediator も発行時に防御的にチェックするが、先に発行してから mediator が
    // 例外を投げると、SSE 購読者には解決されない孤立イベントが見えてしまう。
    const requestId = randomUUID();
    if (allowedOptionIds.has(CANCEL_VOTE_SENTINEL)) {
      throw new CancelSentinelCollisionError(requestId, CANCEL_VOTE_SENTINEL);
    }

    // Publish AFTER the collision check so a violating agent never
    // leaves an orphan `permission_request` on the SSE bus. If the
    // bus is closed (shutdown race), bail before touching the
    // mediator. The mediator's N1 invariant (synchronous register
    // inside the Promise executor) protects against the
    // forgetSession-races-with-issue case ONLY when register runs;
    // refusing to enter the mediator on a publish-failure is the
    // symmetric defense for the publish-failure case.
    // 衝突チェックの「後に」発行するので、違反するエージェントが SSE バスに孤立した `permission_request` を
    // 残すことはない。バスが閉じている（シャットダウンとの競合）場合は mediator に触れる前に抜ける。
    // mediator の N1 不変条件（Promise の executor 内で同期的に登録する）は、登録が実行された場合に限り
    // forgetSession と発行の競合から守ってくれる。発行に失敗したら mediator に入らないことは、
    // 発行失敗ケースに対する対称的な防御になる。
    const published = entry.events.publish({
      type: 'permission_request',
      ...(permissionPromptId ? { promptId: permissionPromptId } : {}),
      data: {
        ...(backgroundTurn ? { backgroundTurn } : {}),
        requestId,
        sessionId: entry.sessionId,
        toolCall: params.toolCall,
        options,
      },
      ...(permissionOriginator
        ? { originatorClientId: permissionOriginator }
        : {}),
    });
    if (!published) return { outcome: { outcome: 'cancelled' } };

    // Index only published requests and remove them when the mediator settles.
    // 発行済みの要求だけを索引に載せ、mediator が決着したら取り除く。
    let interaction: BridgePendingInteraction | undefined;
    try {
      interaction = pendingInteractionFromRequest(requestId, {
        ...params,
        options,
      });
    } catch (error) {
      writeStderrLine(
        `qwen serve: failed to snapshot pending interaction ${requestId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      interaction = fallbackPendingPermissionInteraction(requestId, options);
    }
    entry.pendingPermissionIds.add(requestId);
    if (interaction) entry.pendingInteractions.set(requestId, interaction);
    try {
      const record: PermissionRequestRecord = {
        requestId,
        sessionId: entry.sessionId,
        promptId: appClientId ? appCallId : permissionPromptId,
        ...(backgroundWorkflowApproval
          ? { workflowApprovalToolCallId: params.toolCall.toolCallId }
          : {}),
        originatorClientId: permissionOriginator,
        allowedOptionIds,
        issuedAtMs: Date.now(),
      };
      const resolution = await this.mediator.request(
        record,
        this.permissionTimeoutMs,
      );
      return resolutionToAcpResponse(resolution);
    } finally {
      entry.pendingPermissionIds.delete(requestId);
      entry.pendingInteractions.delete(requestId);
    }
  }

  // 【補足】ACP `session/update` 通知の受け口（エージェントからのストリーミング出力・ツール進捗・
  // モード変更などすべてがここに集まる）。処理の流れ:
  //   1. 破棄された復元セッションや、このチャネルが所有しないセッション宛ては捨てる。
  //   2. 登録済みエントリ（または復元中セッションの EventBus）を引く。
  //   3. prepareSessionUpdateFrames() でイベントフレームを作り、EventBus に発行（→ SSE 購読者へ）。
  //   4. トークン使用量の記録（失敗しても続行）、アーティファクトの取り込み。
  async sessionUpdate(params: SessionNotification): Promise<void> {
    if (this.abandonedRestoreIds.has(params.sessionId)) {
      return;
    }
    if (
      !this.ownsSession(params.sessionId) &&
      !this.inFlightRestoreIds.has(params.sessionId)
    ) {
      writeStderrLine(
        `[demux] session=${params.sessionId} type=session_update action=dropped reason=session_not_owned`,
      );
      return;
    }
    const entry = this.resolveEntry(params.sessionId);
    const events =
      entry?.events ?? this.resolvePendingRestoreEvents(params.sessionId);
    if (!events) return;
    if (
      entry?.restoreState &&
      params.update.sessionUpdate === 'config_option_update'
    ) {
      entry.restoreState.configOptions = params.update.configOptions;
    }
    const update = params.update;
    if (
      entry &&
      update.sessionUpdate === 'tool_call_update' &&
      update._meta?.['backgroundWorkflowApproval'] === true &&
      (update.status === 'completed' || update.status === 'failed')
    ) {
      this.mediator.cancelWorkflowApproval(entry.sessionId, update.toolCallId);
    }
    const prepared = this.prepareSessionUpdateFrames(params, entry);
    for (const frame of prepared.frames) {
      events.publish(frame);
    }
    // Daemon token-burn accounting for LIVE turns only (see method doc). Batch
    // load-replay routes through seedSessionUpdates, not here, so replayed
    // history never lands in the current metrics window. Wrapped so a throwing
    // injected onTokenUsage callback can't skip the critical artifact processing
    // below — metrics are optional, artifacts are not.
    // デーモンのトークン消費集計は「ライブ」のターンのみ対象（メソッドのドキュメント参照）。一括の
    // 読み込みリプレイは seedSessionUpdates を通りここを通らないので、リプレイされた履歴が現在の
    // メトリクス集計期間に入ることはない。注入された onTokenUsage コールバックが例外を投げても、
    // 下の重要なアーティファクト処理を飛ばさないよう try で囲む（メトリクスは任意、アーティファクトは必須）。
    try {
      this.recordLiveTokenUsage(params, entry);
    } catch {
      // Metrics callback failed; artifact processing must still run.
      // メトリクスのコールバックが失敗しても、アーティファクト処理は実行しなければならない。
    }
    if (entry && prepared.artifacts.length > 0) {
      await this.upsertAndPublishArtifacts(
        entry,
        prepared.artifacts,
        {
          trustedPublisher: prepared.trustedPublisher,
        },
        prepared.turn,
      );
    }
  }

  // 【補足】1 件の session/update 通知を、EventBus へ発行するフレーム群に変換する（発行はしない純粋な準備処理）。
  // sessionUpdate()（ライブ）と seedSessionUpdates()（履歴リプレイ）の両方から使われる。
  // - どのターン（promptId）・どのクライアント（originatorClientId）に属するかを決める。
  //   バックグラウンドタスク完了通知やバックグラウンドワークフロー承認はターン外（outsideTurn）として扱う。
  // - A2UI コマンドを別フレームに分離し、元の時刻を serverTimestamp に持ち上げ、アーティファクトを抽出する。
  prepareSessionUpdateFrames(
    params: SessionNotification,
    entry?: BridgeClientSessionEntry,
  ): PreparedSessionUpdateFrames {
    const executionMeta = params.update._meta;
    const backgroundWorkflowApproval =
      executionMeta?.['backgroundWorkflowApproval'] === true;
    const outsideTurn =
      executionMeta?.['source'] === 'background_task_completed' ||
      backgroundWorkflowApproval;
    const backgroundTurn = backgroundWorkflowApproval
      ? undefined
      : parseBackgroundNotificationTurn(executionMeta?.['backgroundTurn']);
    const toolPromptId = executionMeta?.['promptId'];
    const explicitToolPromptId =
      params.update.sessionUpdate === 'tool_call_update' &&
      typeof toolPromptId === 'string' &&
      toolPromptId.length > 0
        ? toolPromptId
        : undefined;
    const promptId = outsideTurn
      ? undefined
      : (backgroundTurn?.turnId ??
        explicitToolPromptId ??
        entry?.activePromptId);
    const toolOriginator = executionMeta?.['originatorClientId'];
    const activeOriginator =
      (entry?.promptActive || !entry?.backgroundTurn) &&
      entry?.activePromptOriginatorClientId
        ? entry.activePromptOriginatorClientId
        : undefined;
    const toolOriginatorClientId =
      typeof toolOriginator === 'string' ? toolOriginator : undefined;
    const originatorClientId =
      outsideTurn || backgroundTurn
        ? undefined
        : explicitToolPromptId
          ? toolOriginatorClientId
          : activeOriginator;
    const turn = {
      ...(promptId ? { promptId } : {}),
      ...(originatorClientId ? { originatorClientId } : {}),
    };
    const frames: Array<Omit<BridgeEvent, 'id' | 'v'>> = [];
    // A2UI-over-MCP: tool_call_update results from an A2UI UI server carry
    // the A2UI command JSON flattened by core (EmbeddedResource -> text, the
    // application/a2ui+json mime is dropped, so detection keys off the
    // server/tool identity). Extract the commands, publish them as a separate
    // `sessionUpdate:'a2ui'` frame for renderer clients, and sanitize the
    // original tool frame so raw command JSON never reaches transcripts/SSE.
    // A2UI-over-MCP: A2UI の UI サーバーからの tool_call_update の結果には、core によって平坦化された
    // A2UI コマンド JSON が含まれる（EmbeddedResource → テキストに変換され、application/a2ui+json の
    // MIME は失われるので、検出はサーバー／ツールの識別子で行う）。コマンドを取り出して、描画クライアント向けに
    // 別の `sessionUpdate:'a2ui'` フレームとして発行し、元のツールフレームはサニタイズして、
    // 生のコマンド JSON がトランスクリプトや SSE に決して届かないようにする。
    const a2ui = extractA2uiToolUpdate(params);
    if (a2ui) {
      // One frame per surface: tool results carrying commands for multiple
      // surfaces are split so every consumer sees a single-surface frame.
      // サーフェス（描画領域）ごとに 1 フレーム。複数サーフェス向けのコマンドを含むツール結果は分割し、
      // どの利用者からも単一サーフェスのフレームに見えるようにする。
      for (const surface of a2ui.surfaces) {
        frames.push({
          type: 'session_update',
          data: {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: 'a2ui',
              a2ui: {
                surfaceId: surface.surfaceId,
                callId: a2ui.callId,
                commands: surface.commands,
              },
              _meta: { serverTimestamp: Date.now(), source: 'a2ui-bridge' },
            },
          },
          ...turn,
        });
      }
      params = a2ui.sanitizedParams;
    }
    // History replay re-emits each persisted record carrying its ORIGINAL
    // wall-clock time as an epoch-ms `timestamp` nested in `update._meta` (set
    // by the message/tool emitters). Lift it to the envelope-level
    // `serverTimestamp` so `EventBus.publish` preserves it instead of stamping
    // publish-time `Date.now()` — otherwise a resumed session renders every
    // historical message at the resume moment instead of when it was sent.
    // Live updates without such a timestamp pass no envelope `_meta` and keep
    // the EventBus `Date.now()` fallback unchanged.
    // 履歴リプレイでは、永続化された各レコードを「元の」実時間（epoch ミリ秒の `timestamp`、メッセージ／
    // ツールの emitter が `update._meta` に設定）付きで再送する。それをエンベロープ階層の `serverTimestamp`
    // に持ち上げることで、`EventBus.publish` が発行時刻の `Date.now()` で上書きせずに保持する。
    // そうしないと、再開したセッションでは過去のメッセージがすべて「再開した瞬間」の時刻で表示されてしまう。
    // そのような timestamp を持たないライブ更新はエンベロープの `_meta` を渡さず、EventBus の
    // `Date.now()` フォールバックがそのまま使われる。
    const updateMeta = (params.update as { _meta?: Record<string, unknown> })
      ._meta;
    const originalTs =
      updateMeta?.['serverTimestamp'] ?? updateMeta?.['timestamp'];
    const serverTimestamp =
      typeof originalTs === 'number' && Number.isFinite(originalTs)
        ? originalTs
        : undefined;
    const artifacts = entry?.artifacts
      ? extractSessionUpdateArtifacts(
          params,
          updateMeta,
          entry.artifacts.inputBatchLimit(),
          entry.sessionId,
        )
      : [];
    const publishParams = sanitizeSessionUpdateArtifacts(params, updateMeta);
    frames.push({
      type: 'session_update',
      data: publishParams,
      ...turn,
      ...(serverTimestamp !== undefined ? { _meta: { serverTimestamp } } : {}),
    });
    return {
      frames,
      artifacts,
      trustedPublisher: isTrustedArtifactToolUpdate(params, updateMeta),
      turn,
    };
  }

  // 【補足】セッション読み込み（session/load）時に、永続化された履歴の SessionUpdate 群を
  // まとめてリプレイ用イベントとして EventBus に流し込む（seedReplayEvents）。ライブ配信とは別経路なので
  // トークン使用量は記録しない。options.ingestArtifacts が false でなければ履歴中のアーティファクトも再登録する。
  async seedSessionUpdates(
    entry: BridgeClientSessionEntry,
    updates: SessionUpdate[],
    options: { ingestArtifacts?: boolean } = {},
  ): Promise<void> {
    const frames: Array<Omit<BridgeEvent, 'id' | 'v'>> = [];
    const artifactBatches: Array<{
      artifacts: SessionArtifactInput[];
      trustedPublisher: boolean;
      turn: Pick<BridgeEvent, 'promptId' | 'originatorClientId'>;
    }> = [];
    for (const update of updates) {
      const prepared = this.prepareSessionUpdateFrames(
        { sessionId: entry.sessionId, update },
        entry,
      );
      frames.push(...prepared.frames);
      if (options.ingestArtifacts !== false && prepared.artifacts.length > 0) {
        artifactBatches.push({
          artifacts: prepared.artifacts,
          trustedPublisher: prepared.trustedPublisher,
          turn: prepared.turn,
        });
      }
    }
    entry.events.seedReplayEvents(frames);
    for (const batch of artifactBatches) {
      await this.upsertAndPublishArtifacts(
        entry,
        batch.artifacts,
        {
          trustedPublisher: batch.trustedPublisher,
        },
        batch.turn,
      );
    }
  }

  // 【補足】イベントは発行せず、履歴中のアーティファクトだけを（ワークスペース準備済み前提で）取り込む。
  // 1 件でも失敗したら例外を投げ、呼び出し元に取り込み失敗を知らせる。
  async ingestSessionUpdateArtifactsReady(
    entry: BridgeClientSessionEntry,
    updates: SessionUpdate[],
  ): Promise<void> {
    for (const update of updates) {
      const prepared = this.prepareSessionUpdateFrames(
        { sessionId: entry.sessionId, update },
        entry,
      );
      if (prepared.artifacts.length === 0) continue;
      const ingested = await this.upsertAndPublishArtifactsReady(
        entry,
        prepared.artifacts,
        { trustedPublisher: prepared.trustedPublisher },
        prepared.turn,
      );
      if (!ingested) throw new Error('Artifact ingestion failed.');
    }
  }

  // 【補足】ワークスペース準備前に保留していたアーティファクトのバッチを先頭から順に取り込む。
  // 成功したバッチだけをキューから外すので、途中で失敗しても未処理分は残り、後で再試行できる。
  async drainDeferredSessionArtifacts(
    entry: BridgeClientSessionEntry,
  ): Promise<void> {
    while (entry.deferredArtifactBatches.length > 0) {
      const batch = entry.deferredArtifactBatches[0];
      const ingested = await this.upsertAndPublishArtifactsReady(
        entry,
        batch.artifacts,
        batch.options,
        batch.turn,
      );
      if (!ingested) throw new Error('Deferred artifact ingestion failed.');
      entry.deferredArtifactBatches.shift();
      entry.deferredArtifactInputCount -= batch.artifacts.length;
    }
  }

  /**
   * Daemon token-burn accounting for LIVE model turns. Called only from
   * `sessionUpdate` (the live session/update fan-in), never from
   * `seedSessionUpdates` — so batch load-replay never lands historical usage in
   * the current metrics window. Additionally guarded on a live `entry`: a stray
   * pending-restore frame (entry not yet registered) is skipped too, so replayed
   * history can't post a phantom burn spike with no model call.
   *
   * Usage rides an otherwise-empty `agent_message_chunk` as `update._meta.usage`
   * with per-round camelCase increments; subagent frames carry their own usage
   * (tagged `parentToolCallId`) and are independent turns, so counting each
   * frame once is the correct total. `_meta`/`usage` are optional and untyped.
   *
   * 日本語
   * ライブのモデルターンに対するデーモンのトークン消費集計。`sessionUpdate`（ライブの session/update の
   * 入口）からのみ呼ばれ、`seedSessionUpdates` からは決して呼ばれない。そのため一括の読み込みリプレイで
   * 過去の使用量が現在のメトリクス集計期間に入ることはない。さらに、ライブの `entry` が存在することも
   * 条件にしている。エントリ未登録の復元中フレームが紛れ込んでもスキップされるので、リプレイされた履歴が
   * モデル呼び出しの無い見せかけの消費スパイクを記録することはない。
   *
   * 使用量は、本文が空の `agent_message_chunk` に `update._meta.usage` として、ラウンドごとの
   * camelCase の増分値で載ってくる。サブエージェントのフレームは自身の使用量を持ち（`parentToolCallId`
   * でタグ付け）、独立したターンなので、各フレームを 1 回ずつ数えれば正しい合計になる。
   * `_meta` / `usage` は任意かつ型付けされていない（そのため typeof で 1 つずつ検証している）。
   */
  private recordLiveTokenUsage(
    params: SessionNotification,
    entry: BridgeClientSessionEntry | undefined,
  ): void {
    if (!this.onTokenUsage || !entry) return;
    const updateMeta = (params.update as { _meta?: Record<string, unknown> })
      ._meta;
    const usage = updateMeta?.['usage'];
    if (usage === null || typeof usage !== 'object') return;
    const inputTokens = (usage as { inputTokens?: unknown }).inputTokens;
    const outputTokens = (usage as { outputTokens?: unknown }).outputTokens;
    if (typeof inputTokens !== 'number' && typeof outputTokens !== 'number') {
      return;
    }
    // `_meta.durationMs` (the LLM API round-trip) rides the same frame, as do
    // the per-round model-API-error / auto-retry increments (absent → 0).
    // `_meta.durationMs`（LLM API の往復時間）も同じフレームに載る。ラウンドごとのモデル API エラー数／
    // 自動リトライ数の増分も同様（無ければ 0）。
    const durationMs = updateMeta?.['durationMs'];
    const apiErrors = updateMeta?.['apiErrors'];
    const apiRetries = updateMeta?.['apiRetries'];
    this.onTokenUsage(
      typeof inputTokens === 'number' ? inputTokens : 0,
      typeof outputTokens === 'number' ? outputTokens : 0,
      typeof durationMs === 'number' ? durationMs : undefined,
      typeof apiErrors === 'number' ? apiErrors : 0,
      typeof apiRetries === 'number' ? apiRetries : 0,
    );
  }

  /**
   * Bounded early-event buffer. The map is scoped to this BridgeClient and
   * therefore to one channel; a stale channel cannot seed a fresh channel's
   * future session. Frames are keyed by sessionId; each entry tracks its
   * `expiresAt` for lazy TTL-based eviction in `bufferEarlyEvent`. Drained by
   * `drainEarlyEvents` whenever the bridge registers a session with a matching
   * id. See MAX_EARLY_EVENT_* constants for capacity bounds.
   *
   * 日本語
   * 上限付きの早期イベントバッファ。この Map はこの BridgeClient、つまり 1 つのチャネルに閉じているので、
   * 古いチャネルが新しいチャネルの将来のセッションにイベントを植え付けることはできない。フレームは
   * sessionId をキーに保持し、各エントリは `bufferEarlyEvent` での遅延的な TTL 追い出しのために
   * `expiresAt` を持つ。ブリッジが一致する ID のセッションを登録するたびに `drainEarlyEvents` で
   * 取り出される。容量の上限は MAX_EARLY_EVENT_* 定数を参照。
   */
  private readonly earlyEvents = new Map<
    string,
    {
      frames: Array<Omit<BridgeEvent, 'id' | 'v'>>;
      expiresAt: number;
    }
  >();

  /**
   * Tombstone for closed/killed session ids. Prevents late
   * `extNotification` from a dying child from leaking into the
   * early-event buffer and being replayed onto a future session
   * that reuses the same id via `session/load` or `session/resume`.
   *
   * Tombstone semantics:
   * - Marked when the bridge removes a sessionId from `byId` (kill
   *   path, channel.exited handler, closeSession).
   * - Concurrently purges any in-flight `earlyEvents[id]`.
   * - `bufferEarlyEvent` rejects tombstoned ids.
   * - `drainEarlyEvents` clears the tombstone — a fresh
   *   `createSessionEntry` for the same id is a legitimate
   *   "load/resume of a persisted session id" case.
   * - TTL = `EARLY_EVENT_TTL_MS` (60s) — same as the early-event
   *   buffer, so by the time a tombstone expires there can be no
   *   stale frame for that id anywhere in the system.
   *
   * 日本語
   * 終了／強制終了されたセッション ID の墓標（tombstone）。終了しかけの子プロセスから遅れて届いた
   * `extNotification` が早期イベントバッファに入り込み、`session/load` や `session/resume` で同じ ID を
   * 再利用した将来のセッションへリプレイされてしまうのを防ぐ。
   *
   * 墓標の意味論:
   * - ブリッジが `byId` から sessionId を取り除くとき（kill 経路、channel.exited ハンドラ、closeSession）に付ける。
   * - 同時に、処理中の `earlyEvents[id]` も消去する。
   * - `bufferEarlyEvent` は墓標付きの ID を拒否する。
   * - `drainEarlyEvents` は墓標を消す。同じ ID に対する新しい `createSessionEntry` は
   *   「永続化されたセッション ID の load/resume」という正当なケースだから。
   * - TTL = `EARLY_EVENT_TTL_MS`（60 秒）。早期イベントバッファと同じなので、墓標が期限切れになる頃には
   *   その ID の古いフレームはシステムのどこにも残っていない。
   * 【補足】Map の値は期限（epoch ミリ秒）。
   */
  private readonly tombstonedSessionIds = new Map<string, number>();

  /** Restore ownership for `sessionUpdate` and artifact demultiplexing. （復元中のセッション ID。`sessionUpdate` とアーティファクト振り分けで「所有している」とみなすため） */
  private readonly inFlightRestoreIds = new Set<string>();

  /**
   * Registrations allowed to buffer early extended notifications through an
   * ordinary close tombstone. This includes restores and caller-supplied-id
   * spawns, and lasts only until their ACP registration attempt settles.
   *
   * 日本語
   * 通常の close による墓標があっても、早期の拡張通知をバッファすることを許される登録中のセッション ID。
   * 復元と、呼び出し元が ID を指定した起動（spawn）が含まれ、その ACP 登録の試みが決着するまでの間だけ有効。
   */
  private readonly inFlightSessionRegistrationIds = new Set<string>();

  /**
   * Restore ids whose caller timed out while the non-cancellable ACP request
   * continues.
   *
   * 日本語
   * 呼び出し元はタイムアウトしたが、キャンセルできない ACP 要求がまだ続いている復元セッションの ID。
   * 【補足】これらの ID 宛ての sessionUpdate は sessionUpdate() の冒頭で捨てられる。
   */
  private readonly abandonedRestoreIds = new Set<string>();

  // 【補足】バックグラウンド通知ターンを終了させる。該当ターンの保留中の権限要求をキャンセルし、
  // `turn_complete` と `background_notification_turn_complete` の 2 つのイベントを発行した後、
  // onAutomaticTurnEnded で取りこぼした mid-turn メッセージの確定をブリッジに依頼する。
  // turnId が現在のバックグラウンドターンと一致しない場合は何もしない（古い終了要求の無視）。
  finishBackgroundTurn(
    sessionId: string,
    turnId: string,
    reason: string,
  ): void {
    const entry = this.resolveEntry(sessionId);
    if (
      !entry ||
      !this.ownsSession(sessionId) ||
      entry.backgroundTurn?.turnId !== turnId
    )
      return;
    const backgroundTurn = entry.backgroundTurn;
    delete entry.backgroundTurn;
    // The turn's own permission requests are attributed to its turnId
    // (`requestPermission`). Ending the turn must cancel them: the child has
    // stopped waiting on the RPC, and with the mediator timer disabled an
    // orphaned approval would otherwise pend for the life of the session.
    // このターン自身の権限要求は、その turnId に紐づけられている（`requestPermission` 参照）。
    // ターン終了時にはそれらをキャンセルしなければならない。子プロセスは既に RPC の待機をやめており、
    // mediator のタイマーが無効な場合、取り残された承認はセッションが続く限り保留され続けてしまう。
    this.mediator.cancelForPrompt(sessionId, turnId);
    entry.events.publish({
      type: 'turn_complete',
      promptId: turnId,
      data: {
        sessionId,
        promptId: turnId,
        stopReason: reason,
        backgroundTurn,
      },
    });
    entry.events.publish({
      type: 'background_notification_turn_complete',
      promptId: turnId,
      data: { sessionId, reason, turnId },
    });
    this.onAutomaticTurnEnded?.(sessionId);
  }

  /**
   * Handle child->bridge ACP `extMethod` requests (calls that expect a
   * response, unlike `extNotification`). Served methods:
   * `qwen/control/client_mcp/message` (reverse tool channel),
   * `qwen/control/create-sub-session` (the `create_sub_session` tool → daemon
   * spawns a sub-session and, for `'first-turn'`, returns its first-turn
   * result), and `craft/drainMidTurnQueue`: the ACP child calls the last one
   * between tool batches to pull any messages the browser queued mid-turn. We splice the per-session
   * queue, return them to the child as the response, and — when non-empty —
   * publish a `mid_turn_message_injected` SSE frame so the browser can move
   * those messages out of its pending queue and render the immediate echo.
   * Unknown methods reject with ACP `methodNotFound` (-32601), matching
   * the SDK's
   * default for an unimplemented client surface; the child's drain caller
   * treats that as "drain unsupported" and stops asking.
   *
   * 日本語
   * 子 → ブリッジの ACP `extMethod` 要求（`extNotification` と違い応答を期待する呼び出し）を処理する。
   * 対応するメソッド: `qwen/control/client_mcp/message`（逆方向ツールチャネル）、
   * `qwen/control/create-sub-session`（`create_sub_session` ツール → デーモンがサブセッションを起動し、
   * `'first-turn'` の場合は最初のターンの結果を返す）、そして `craft/drainMidTurnQueue`。
   * 最後のものは、ACP 子プロセスがツールのバッチの合間に呼び出し、ブラウザがターン途中でキューに積んだ
   * メッセージを取り出す。セッションごとのキューから splice で取り出し、応答として子に返し、空でなければ
   * `mid_turn_message_injected` SSE フレームを発行する。これでブラウザはそれらのメッセージを保留キューから
   * 外し、即座にエコー表示できる。未知のメソッドは ACP の `methodNotFound`（-32601）で拒否する。
   * これは未実装のクライアント機能に対する SDK の既定動作と同じで、子プロセス側の drain 呼び出しは
   * それを「drain 非対応」とみなして以後問い合わせない。
   * 【補足】実際には上記以外にも、ワークフロー祖先の信頼確認、`_qwencode/start_turn`、サブセッションの
   * ワークスペース解決、スケジュールタスク作成、Live 系、チャネル配信、外部ツールガード、
   * TODO stop guard、Goal 引き継ぎなど多数のメソッドをここで振り分けている（if の連鎖による demux）。
   */
  async extMethod(
    method: string,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (method === WORKFLOW_ANCESTOR_TRUST_METHOD) {
      return this.handleWorkflowAncestorTrust(params);
    }
    // 【補足】子プロセスがバックグラウンド通知ターンを開始する要求。他のターン（通常プロンプト／Goal／
    // 別のバックグラウンドターン）が動いていれば拒否する。受理したらターン開始を示すメッセージを発行する。
    // 同じ turnId での再要求は冪等（idempotent）に accepted: true を返す。
    if (method === '_qwencode/start_turn') {
      const sessionId = params['sessionId'];
      const turn = parseBackgroundNotificationTurn(params);
      const afterPromptId = params['afterPromptId'];
      if (
        typeof sessionId !== 'string' ||
        !this.ownsSession(sessionId) ||
        params['source'] !== 'background_notification' ||
        !turn ||
        (afterPromptId !== undefined && typeof afterPromptId !== 'string')
      )
        return { accepted: false };
      const entry = this.resolveEntry(sessionId);
      if (!entry) return { accepted: false };
      const alreadyStarted = entry.backgroundTurn?.turnId === turn.turnId;
      if (this.onBackgroundTurnStart) {
        if (!(await this.onBackgroundTurnStart(sessionId, turn, afterPromptId)))
          return { accepted: false };
      } else {
        if (
          !alreadyStarted &&
          (entry.promptActive || entry.goalTurnActive || entry.backgroundTurn)
        )
          return { accepted: false };
        entry.backgroundTurn = turn;
      }
      if (alreadyStarted) return { accepted: true };
      entry.events.publish({
        type: 'session_update',
        promptId: turn.turnId,
        data: {
          sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: turn.label ?? turn.taskId },
            _meta: {
              source: 'background_notification_turn_started',
              qwenDiscreteMessage: true,
              backgroundTurn: turn,
            },
          },
        },
      });
      return { accepted: true };
    }
    // Reverse tool channel (issue #5626, Phase 2): the child's session
    // `McpClientManager` routes a client-hosted MCP server's
    // `sendSdkMcpMessage` UP to the parent through this method. We hand the
    // JSON-RPC `payload` to the per-WS-connection `ClientMcpRegistrar` (looked
    // up by `server` name), which carries it down the daemon WS to the
    // extension and returns the correlated response.
    // 逆方向ツールチャネル（issue #5626, Phase 2）: 子プロセスのセッションの `McpClientManager` は、
    // クライアントがホストする MCP サーバーの `sendSdkMcpMessage` を、このメソッド経由で親へ「上向きに」
    // 送る。JSON-RPC の `payload` を WS 接続ごとの `ClientMcpRegistrar`（`server` 名で検索）に渡し、
    // それがデーモンの WS を通って拡張機能へ届け、対応する応答を返す。
    if (method === SERVE_CONTROL_EXT_METHODS.clientMcpMessage) {
      return this.handleClientMcpMessage(params);
    }
    if (method === SERVE_CONTROL_EXT_METHODS.resolveSubSessionWorkspace) {
      const resolve = this.onResolveSubSessionWorkspace;
      if (!resolve) throw RequestError.methodNotFound(method);

      const callerSessionId = this.requireSubSessionCaller(params);
      const workspace = params['workspace'];
      if (!isSubSessionWorkspaceSelector(workspace)) {
        throw RequestError.invalidParams(
          undefined,
          'Invalid workspace selector',
        );
      }
      return { ...resolve(callerSessionId, workspace) };
    }
    if (method === SERVE_CONTROL_EXT_METHODS.createSubSession) {
      return this.handleCreateSubSession(params);
    }
    if (
      method === SERVE_CONTROL_EXT_METHODS.createCurrentSessionScheduledTask
    ) {
      return this.handleCreateCurrentSessionScheduledTask(params);
    }
    if (method === SERVE_CONTROL_EXT_METHODS.liveCaptureScreenContext) {
      return this.handleLiveScreenContextCapture(params);
    }
    if (method === SERVE_CONTROL_EXT_METHODS.liveTaskTool) {
      return this.handleLiveTaskTool(params);
    }
    if (method === SERVE_CONTROL_EXT_METHODS.liveSpeakToUser) {
      return this.handleLiveSpeakToUser(params);
    }
    if (method === SERVE_CONTROL_EXT_METHODS.channelDelivery) {
      return this.handleChannelDelivery(params);
    }
    if (method === SERVE_CONTROL_EXT_METHODS.externalToolGuardPrepare) {
      return this.handleExternalToolGuardPrepare(params);
    }
    if (method === TODO_STOP_GUARD_CONTINUATION_CLAIM_METHOD) {
      return this.handleTodoStopGuardContinuationClaim(params);
    }
    // 【補足】Goal ターンへの引き継ぎ: プロンプト FIFO（promptQueue）の末尾が落ち着くまで待ってから応答する。
    if (method === MID_TURN_GOAL_HANDOFF_METHOD) {
      const sessionId = params['sessionId'];
      if (typeof sessionId !== 'string' || !this.ownsSession(sessionId))
        return {};
      const entry = this.resolveEntry(sessionId);
      if (!entry) return {};
      // A prompt admitted during settlement can take the tail before the
      // queued correction is promoted. Keep waiting through that promotion.
      // 決着処理の間に受理されたプロンプトが、キュー済みの修正が昇格する前に末尾を取ることがある。
      // その昇格が終わるまで待ち続ける。
      // 【補足】await の間に promptQueue が差し替わっていたら、新しい末尾を再度待つ（do-while ループ）。
      let current: Promise<void> | undefined;
      do {
        current = entry.promptQueue;
        await current;
      } while (
        entry.promptQueue !== current &&
        this.resolveEntry(sessionId) === entry
      );
      return {};
    }
    // 【補足】ここから下は craft/drainMidTurnQueue（ターン途中メッセージの取り出し）の処理。
    if (method !== MID_TURN_QUEUE_DRAIN_METHOD) {
      throw RequestError.methodNotFound(method);
    }
    const sessionId =
      typeof params['sessionId'] === 'string'
        ? (params['sessionId'] as string)
        : undefined;
    // The drain always carries a sessionId; without one we can't route it on a
    // multi-session channel (and `resolveEntry(undefined)` would throw there),
    // so answer with an empty drain rather than poisoning the turn.
    // drain は常に sessionId を持つ。無い場合はマルチセッションのチャネルで振り分けられない
    // （そこでは `resolveEntry(undefined)` が例外を投げる）ので、ターンを壊すのではなく空の drain で応答する。
    if (!sessionId) return { messages: [], items: [], hasQueuedPrompt: false };
    if (!this.ownsSession(sessionId)) {
      return { messages: [], items: [], hasQueuedPrompt: false };
    }
    const entry = this.resolveEntry(sessionId);
    if (!entry) return { messages: [], items: [], hasQueuedPrompt: false };
    // A turn cancelled by a permission fence takes no new input.
    // 権限フェンスによってキャンセルされたターンは、新しい入力を受け付けない。
    if (entry.workspaceChangeFence !== undefined) {
      return { messages: [], items: [], hasQueuedPrompt: false };
    }
    const requestedPromptId = params['promptId'];
    if (
      requestedPromptId !== undefined &&
      (typeof requestedPromptId !== 'string' ||
        !ownsActivePrompt(entry, requestedPromptId) ||
        (entry.promptActive === true &&
          requestedPromptId !== entry.activePromptId))
    ) {
      return { messages: [], items: [], hasQueuedPrompt: false };
    }
    // The child knows which execution is draining during a prompt handoff.
    // Capture ownership before attachment I/O can yield to the next turn.
    // プロンプトの引き継ぎ中は、どの実行が drain しているかを子プロセスが知っている。
    // 添付ファイルの I/O で次のターンに制御が移る（yield する）前に、所有者を確定しておく。
    const promptId = requestedPromptId ?? currentTurnMetadata(entry).promptId;
    const queuedBefore = [...entry.midTurnMessageQueue];
    // A send-now request that arrives while this drain resolves attachments
    // waits for its answer, so the child never sees the request ahead of a
    // drain that did not take that request's messages.
    // この drain が添付ファイルを解決している間に届いた「今すぐ送信」要求は、この drain の応答を待つ。
    // そうすれば子プロセスは、その要求のメッセージを取っていない drain より先に要求を見ることはない。
    entry.midTurnDrainsAnswering = (entry.midTurnDrainsAnswering ?? 0) + 1;
    const answered = () => {
      entry.midTurnDrainsAnswering = (entry.midTurnDrainsAnswering ?? 1) - 1;
      const sendNow = entry.sendNowAfterDrains;
      if (entry.midTurnDrainsAnswering > 0 || !sendNow) return;
      // Keep the request revocable until the drain answer is written.
      // drain の応答が書き出されるまで、その要求を取り消し可能なままにしておく。
      // 【補足】setImmediate で現在の I/O コールバック処理の後に遅延させ、応答送出を先に済ませる。
      setImmediate(() => {
        if (
          entry.sendNowAfterDrains !== sendNow ||
          (entry.midTurnDrainsAnswering ?? 0) > 0
        ) {
          return;
        }
        delete entry.sendNowAfterDrains;
        sendNow();
      });
    };
    // A send-now drain takes only the user's own messages: queue-only steering
    // keeps its tool-boundary delivery and the settle path its caller drives.
    // 「今すぐ送信」の drain はユーザー自身のメッセージだけを取る。queue-only の指示（steering）は
    // ツール境界での配信と、呼び出し元が駆動する決着経路をそのまま保つ。
    const drained =
      params['userInputOnly'] === true
        ? takeUserMidTurnMessages(entry.midTurnMessageQueue)
        : entry.midTurnMessageQueue.splice(0);
    if (drained.length > 0) {
      // Claim the ids before media I/O yields so retries and removals cannot
      // observe a drained message as neither queued nor settled.
      // メディア I/O で制御が移る前に ID を確保しておく。そうしないと、再試行や削除の処理から、
      // 取り出したメッセージが「キューにも確定済みにも無い」状態に見えてしまう。
      // 【補足】settledMidTurnMessageIds は上限 MID_TURN_RECONCILIATION_RING_SIZE のリングとして古いものを捨てる。
      for (const item of drained) {
        entry.settledMidTurnMessageIds.push(item.messageId);
      }
      if (
        entry.settledMidTurnMessageIds.length >
        MID_TURN_RECONCILIATION_RING_SIZE
      ) {
        entry.settledMidTurnMessageIds.splice(
          0,
          entry.settledMidTurnMessageIds.length -
            MID_TURN_RECONCILIATION_RING_SIZE,
        );
      }
    }
    // Shared across every message in this drain: one stored attachment that
    // several queued messages reference is read and base64-encoded once
    // instead of once per message.
    // この drain 内のすべてのメッセージで共有する。複数のキュー済みメッセージが参照する 1 つの保存済み添付は、
    // メッセージごとではなく 1 回だけ読み込まれ base64 エンコードされる。
    // 【補足】同じ添付が 2 回目以降に現れた場合は送らず、degraded として「劣化マーカー」を付ける。
    const attachmentMemo = new Map<string, Promise<ContentBlock>>();
    const serializedAttachmentIds = new Set<string>();
    const items: Array<{
      messageId: string;
      displayText: string;
      content: ContentBlock[];
      queueOnly?: true;
      _meta?: Record<string, unknown>;
      attachmentReferences?: SessionAttachmentReference[];
    }> = [];
    try {
      for (const item of drained) {
        let degraded = 0;
        const planned = (item.content ?? []).filter((block) => {
          if (!isSessionAttachmentReference(block)) return true;
          if (serializedAttachmentIds.has(block.attachmentId)) {
            degraded += 1;
            return false;
          }
          serializedAttachmentIds.add(block.attachmentId);
          return true;
        });
        let resolvedBlocks: ContentBlock[];
        let attachmentReferences: SessionAttachmentReference[];
        try {
          resolvedBlocks = await entry.attachments.resolveContent(
            planned,
            attachmentMemo,
          );
          attachmentReferences = planned.filter(isSessionAttachmentReference);
        } catch (error) {
          // Only a gone/invalid reference degrades — per block, so one dead
          // reference drops itself and keeps its siblings. Any other error
          // (fd exhaustion, I/O failure) propagates instead of silently
          // destroying every message sharing the attachment.
          // 劣化扱いにするのは、消えた／無効な参照だけ。しかもブロック単位なので、1 つの死んだ参照は
          // 自分だけ落ちて兄弟ブロックは残る。それ以外のエラー（fd 枯渇、I/O 障害）は、その添付を共有する
          // すべてのメッセージを黙って破棄するのではなく、上へ伝播させる。
          if (!(error instanceof SessionAttachmentReferenceError)) throw error;
          writeStderrLine(
            `[mid-turn] session=${JSON.stringify(entry.sessionId)} degraded attachment for message ${JSON.stringify(item.messageId)}: ${JSON.stringify(error instanceof Error ? error.message : String(error))}`,
          );
          const perBlock = await entry.attachments.resolveContentDegrading(
            planned,
            attachmentMemo,
          );
          resolvedBlocks = perBlock.resolvedBlocks;
          attachmentReferences = perBlock.retainedBlocks.filter(
            isSessionAttachmentReference,
          );
          degraded += perBlock.degraded;
        }
        let content: ContentBlock[] = [
          ...(item.text ? [{ type: 'text' as const, text: item.text }] : []),
          ...resolvedBlocks,
        ];
        if (degraded > 0) content = withAttachmentDegradationMarker(content);
        items.push({
          messageId: item.messageId,
          displayText: item.text,
          content,
          ...(item.queueOnly ? { queueOnly: true } : {}),
          ...(attachmentReferences.length > 0 ? { attachmentReferences } : {}),
        });
      }
    } catch (error) {
      // Non-media resolution failure after the splice + settle above: the
      // store still holds the bytes, so hand the messages back to the queue
      // for the next drain instead of losing them, and take their ids back
      // out of the settled ring so a same-id retry is not acked as already
      // delivered.
      // splice と確定処理の後で、メディア以外の解決に失敗した場合: ストアにはまだバイト列が残っているので、
      // メッセージを失うのではなく次の drain のためにキューへ戻し、確定済みリングからも ID を取り除く。
      // そうしないと、同じ ID での再試行が「配信済み」として承認されてしまう。
      const requeued = new Set(drained.map((queued) => queued.messageId));
      const ring = entry.settledMidTurnMessageIds;
      const kept = ring.filter((id) => !requeued.has(id));
      ring.splice(0, ring.length, ...kept);
      requeueMidTurnMessages(entry.midTurnMessageQueue, queuedBefore, drained);
      writeStderrLine(
        `[mid-turn] session=${JSON.stringify(entry.sessionId)} drain failed, requeued ${drained.length} message(s): ${JSON.stringify(error instanceof Error ? error.message : String(error))}`,
      );
      answered();
      throw error;
    }
    // Queue-only entries are private coordinator steering, not UI transcript.
    // queue-only のエントリはコーディネーター内部の指示であり、UI のトランスクリプトには載せない。
    const echoed = drained.filter((item) => !item.queueOnly);
    const messages = drained.map((item) => item.text);
    // Structured twin of `messages` carrying any queued media blocks. The ACP
    // child prefers `items` when present and falls back to `messages`, so
    // text-only entries surface as a single text block and old children keep
    // working unchanged. References travel beside the resolved content so the
    // child can persist replay-safe metadata rather than inline bytes.
    // `messages` の構造化された双子（twin）で、キュー済みのメディアブロックを持つ。ACP 子プロセスは
    // `items` があればそれを優先し、無ければ `messages` にフォールバックするので、テキストのみのエントリは
    // 単一のテキストブロックとして現れ、古い子プロセスも変更なしで動き続ける。参照は解決済みの内容と並べて
    // 送られるので、子はインラインのバイト列ではなくリプレイに安全なメタデータを永続化できる。
    // 【補足】このコメントは上で組み立てた `items` についての説明。直下の hasQueuedPrompt は
    // 「キューで待っている（中断されていない）プロンプトがあるか」で、子が早めにターンを切り上げる判断に使う【推測】。
    const hasQueuedPrompt = entry.pendingPromptList.some(
      (prompt) =>
        prompt.state === 'queued' && !prompt.abortController.signal.aborted,
    );
    if (echoed.length > 0) {
      // `publish()` never throws — it returns `undefined` on a closed bus (see
      // EventBus.publish's never-throws contract: "Don't add try/catch wrappers
      // around publish()"). Capture the result instead. A dropped frame is
      // teardown-only: the child still gets the spliced messages below, but the
      // browser must recover the handoff from the reconciliation ring.
      // `publish()` は例外を投げない。バスが閉じていれば `undefined` を返す（EventBus.publish の
      // 「例外を投げない」契約: 「publish() を try/catch で包まないこと」を参照）。そこで戻り値を受け取る。
      // フレームが捨てられるのは終了処理中だけで、子プロセスは下で取り出したメッセージを受け取るが、
      // ブラウザは引き継ぎ内容を再調整用リング（reconciliation ring）から復元する必要がある。
      const published = entry.events.publish({
        type: MID_TURN_MESSAGE_INJECTED_EVENT,
        ...(promptId ? { promptId } : {}),
        data: {
          sessionId: entry.sessionId,
          messages: echoed.map((item) => item.text),
          messageIds: echoed.map((item) => item.messageId),
          // Carry the structured `items` twin (content blocks per message) so
          // the browser-side echo renderer can show attached images alongside
          // the message text. Older consumers that don't read this field keep
          // working unchanged.
          // 構造化された双子 `items`（メッセージごとのコンテンツブロック）も載せ、ブラウザ側のエコー描画で
          // 添付画像をメッセージ本文と並べて表示できるようにする。このフィールドを読まない古い利用者は
          // 変更なしで動き続ける。
          items: echoed.map((item) => ({
            ...(item.content && item.content.length > 0
              ? { content: item.content }
              : {}),
          })),
        },
      });
      writeStderrLine(
        published
          ? `[mid-turn] session=${entry.sessionId} drained=${messages.length} echoed=${echoed.length} injected into running turn`
          : `[mid-turn] session=${entry.sessionId} drained=${messages.length} echoed=${echoed.length} echo frame dropped (bus closed); reconciliation required`,
      );
    }
    answered();
    return { messages, items, hasQueuedPrompt };
  }

  // 【補足】外部ツールガードの事前確認要求（子プロセスがツールを実行する直前に呼ぶ）。
  // 1. パラメータを厳密に型検証。2. セッション所有とアクティブなプロンプトの一致を確認。
  // 3. ホストのガードハンドラに判定させる（await）。4. 判定待ちの間にセッション／プロンプトが
  //    入れ替わっていないかを再確認してから（TOCTOU 対策）、正規化した結果を返す。
  private async handleExternalToolGuardPrepare(
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (!this.externalToolGuard) {
      throw RequestError.methodNotFound(
        SERVE_CONTROL_EXT_METHODS.externalToolGuardPrepare,
      );
    }
    const sessionId = params['sessionId'];
    const promptId = params['promptId'];
    const toolCallId = params['toolCallId'];
    const toolName = params['toolName'];
    const args = params['arguments'];
    const permissionChecked = params['permissionChecked'];
    if (
      typeof sessionId !== 'string' ||
      sessionId.length === 0 ||
      (promptId !== undefined &&
        (typeof promptId !== 'string' || promptId.length === 0)) ||
      typeof toolCallId !== 'string' ||
      toolCallId.length === 0 ||
      typeof toolName !== 'string' ||
      toolName.length === 0 ||
      !isRecord(args) ||
      (permissionChecked !== undefined &&
        typeof permissionChecked !== 'boolean')
    ) {
      throw RequestError.invalidParams(
        undefined,
        'Invalid external tool guard request',
      );
    }
    // Context-less shell checks (subagents, cron turns, resumed background
    // agents) carry no prompt binding; they are validated by session
    // ownership alone. The host handler decides whether its policy can run
    // without a live prompt.
    // コンテキストを持たないシェルのチェック（サブエージェント、cron のターン、再開されたバックグラウンド
    // エージェント）はプロンプトとの紐づけを持たず、セッションの所有だけで検証される。ライブのプロンプト無しで
    // ポリシーを実行できるかどうかはホスト側のハンドラが決める。
    const promptScoped = promptId !== undefined;
    if (!this.ownsSession(sessionId)) {
      throw RequestError.invalidParams(
        undefined,
        'External tool guard session is not owned by this connection',
      );
    }
    const entry = this.resolveEntry(sessionId);
    if (!entry || (promptScoped && !ownsActivePrompt(entry, promptId))) {
      throw RequestError.invalidParams(
        undefined,
        'External tool guard prompt is not the active prompt',
      );
    }
    const invocationCwd = params['invocationCwd'];
    const decision: unknown = await this.externalToolGuard({
      sessionId: entry.sessionId,
      ...(promptScoped ? { promptId } : {}),
      toolCallId,
      toolName,
      arguments: args,
      ...(permissionChecked === true ? { permissionChecked: true } : {}),
      effectiveCwd: entry.effectiveCwd,
      // Forwarded verbatim and explicitly untrusted: the host policy decides
      // whether it can establish this scope from state it owns.
      // 加工せずそのまま転送するが、明示的に「信頼できない値」として扱う。ホストのポリシーが、
      // 自身の保持する状態からこのスコープを確立できるかを判断する。
      ...(typeof invocationCwd === 'string' && invocationCwd.length > 0
        ? { invocationCwd }
        : {}),
    });
    const currentEntry = this.resolveEntry(sessionId);
    if (
      !this.ownsSession(sessionId) ||
      currentEntry !== entry ||
      (promptScoped && !ownsActivePrompt(currentEntry, promptId))
    ) {
      throw RequestError.invalidParams(
        undefined,
        'External tool guard prompt is no longer active',
      );
    }
    return normalizeExternalToolGuardResult(decision);
  }

  // 【補足】ワークフローの祖先ディレクトリ信頼確認。子プロセスが「作業ディレクトリの祖先ディレクトリ群を
  // 信頼してよいか」を問い合わせる。安全側に倒す設計で、少しでも状態が怪しければすべて false（denied）を返す:
  // - セッション所有・エントリ一致・cwd 不変・cwd 変更中でない（cwdChangeEpoch が偶数）・終了中でない・
  //   フェンス無し、を isCurrent() で確認。
  // - fs.realpath で実際の作業ディレクトリが要求の canonicalTargetDir と一致するかを、ホストへの問い合わせの
  //   前後 2 回確認する（await の間の状態変化やシンボリックリンク差し替えへの対策）。
  // - 例外はすべて denied に変換する。
  private async handleWorkflowAncestorTrust(
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (!this.onWorkflowAncestorTrust) {
      throw RequestError.methodNotFound(WORKFLOW_ANCESTOR_TRUST_METHOD);
    }
    const request = parseWorkflowAncestorTrustRequest(params);
    if (!request) {
      throw RequestError.invalidParams(
        undefined,
        'Invalid workflow ancestor trust request',
      );
    }
    const { sessionId, canonicalTargetDir, ancestorDirs } = request;
    const count = ancestorDirs.length;
    const denied = () => ({ v: 1, trusted: Array<boolean>(count).fill(false) });
    if (count === 0) return { v: 1, trusted: [] };
    if (!this.ownsSession(sessionId)) return denied();
    const entry = this.resolveEntry(sessionId);
    if (!entry || entry.sessionId !== sessionId) return denied();
    const { effectiveCwd, workspaceCwd } = entry;
    const cwdChangeEpoch = entry.cwdChangeEpoch ?? 0;
    const isCurrent = () =>
      this.ownsSession(sessionId) &&
      this.resolveEntry(sessionId) === entry &&
      entry.sessionId === sessionId &&
      entry.effectiveCwd === effectiveCwd &&
      entry.workspaceCwd === workspaceCwd &&
      cwdChangeEpoch % 2 === 0 &&
      (entry.cwdChangeEpoch ?? 0) === cwdChangeEpoch &&
      !entry.closing &&
      entry.workspaceChangeFence === undefined;
    if (!isCurrent()) return denied();
    try {
      if (
        (await fs.realpath(effectiveCwd)) !== canonicalTargetDir ||
        !isCurrent()
      )
        return denied();
      const decision = await this.onWorkflowAncestorTrust({
        sessionId,
        workspaceCwd,
        effectiveCwd,
        canonicalTargetDir,
        ancestorDirs,
      });
      const response: unknown = { v: 1, trusted: decision?.trusted };
      if (
        !isWorkflowAncestorTrustResponse(response, count) ||
        typeof decision.isCurrent !== 'function'
      )
        return denied();
      const decisions = [...response.trusted];
      if (
        (await fs.realpath(effectiveCwd)) !== canonicalTargetDir ||
        !isCurrent() ||
        decision.isCurrent() !== true
      )
        return denied();
      return { v: 1, trusted: decisions };
    } catch {
      return denied();
    }
  }

  // 【補足】TODO stop guard（未完了 TODO が残っているのにターンが止まろうとしたとき、続行を促す仕組み）の
  // 継続権の要求（claim）。キューに別のプロンプトが待っている場合は継続を譲り（claimed: false）、
  // ユーザーの次の入力を優先させる。promptId 指定時は、そのプロンプトが実行中の唯一のプロンプトであることを要求する。
  private handleTodoStopGuardContinuationClaim(
    params: Record<string, unknown>,
  ): Record<string, unknown> {
    const sessionId =
      typeof params['sessionId'] === 'string' && params['sessionId'].length > 0
        ? params['sessionId']
        : undefined;
    if (!sessionId) return { claimed: false, hasQueuedPrompt: false };
    if (!this.ownsSession(sessionId)) {
      return { claimed: false, hasQueuedPrompt: false };
    }
    const entry = this.resolveEntry(sessionId);
    if (!entry) return { claimed: false, hasQueuedPrompt: false };

    const livePrompts = entry.pendingPromptList.filter(
      (prompt) => !prompt.abortController.signal.aborted,
    );
    const promptId =
      typeof params['promptId'] === 'string' && params['promptId'].length > 0
        ? params['promptId']
        : undefined;

    if (promptId) {
      const ownsRunningPrompt =
        entry.backgroundTurn?.turnId === promptId ||
        (entry.activePromptId === promptId &&
          livePrompts.some(
            (prompt) =>
              prompt.promptId === promptId && prompt.state === 'running',
          ));
      const hasCompetingRunningPrompt = livePrompts.some(
        (prompt) => prompt.promptId !== promptId && prompt.state === 'running',
      );
      if (!ownsRunningPrompt || hasCompetingRunningPrompt) {
        return { claimed: false, hasQueuedPrompt: false };
      }

      const hasQueuedPrompt = livePrompts.some(
        (prompt) => prompt.state === 'queued',
      );
      if (hasQueuedPrompt) {
        entry.todoStopGuardAwaitingQueuedPromptOwnerPromptId = promptId;
        return { claimed: false, hasQueuedPrompt: true };
      }
      if (entry.todoStopGuardAwaitingQueuedPromptOwnerPromptId === promptId) {
        delete entry.todoStopGuardAwaitingQueuedPromptOwnerPromptId;
      }
      return { claimed: true, hasQueuedPrompt: false };
    }

    if (entry.promptActive || entry.backgroundTurn || livePrompts.length > 0) {
      return { claimed: false, hasQueuedPrompt: false };
    }
    return { claimed: true, hasQueuedPrompt: false };
  }

  // 【補足】チャネル配信要求（エージェントの出力を Slack 等の外部チャネルへ送る）。
  // - source が 'prompt' なら promptId === deliveryId、'scheduled' なら deliveryId === `${taskId}:${firedAt}`
  //   という相関（correlation）を検証し、許可されたキー以外を含む要求も拒否する（子プロセスは信頼境界の外）。
  // - ホストのハンドラ（onChannelDelivery）の例外は失敗結果に変換し、結果を `channel_delivery_result`
  //   イベントとして発行した上で子に返す。
  private async handleChannelDelivery(
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (!this.onChannelDelivery) {
      throw RequestError.methodNotFound(
        SERVE_CONTROL_EXT_METHODS.channelDelivery,
      );
    }
    const sessionId = params['sessionId'];
    if (
      typeof sessionId !== 'string' ||
      sessionId.length === 0 ||
      !this.ownsSession(sessionId)
    ) {
      throw RequestError.invalidParams(
        undefined,
        '`sessionId` must name a session owned by this connection',
      );
    }
    const entry = this.resolveEntry(sessionId);
    if (!entry) {
      throw RequestError.invalidParams(undefined, 'Unknown `sessionId`');
    }
    const deliveryId = params['deliveryId'];
    const source = params['source'];
    const text = params['text'];
    const rawTarget = params['target'];
    if (
      !isBoundedChannelDeliveryString(deliveryId) ||
      (source !== 'prompt' && source !== 'scheduled') ||
      typeof text !== 'string' ||
      text.length > MAX_CHANNEL_DELIVERY_TEXT_CHARS ||
      !isChannelDeliveryTarget(rawTarget)
    ) {
      throw RequestError.invalidParams(
        undefined,
        'Invalid channel delivery request',
      );
    }
    const promptId = params['promptId'];
    const taskId = params['taskId'];
    const firedAt = params['firedAt'];
    const allowedKeys =
      source === 'prompt'
        ? new Set([
            'sessionId',
            'deliveryId',
            'source',
            'target',
            'text',
            'promptId',
          ])
        : new Set([
            'sessionId',
            'deliveryId',
            'source',
            'target',
            'text',
            'taskId',
            'firedAt',
          ]);
    const correlationValid =
      source === 'prompt'
        ? isBoundedChannelDeliveryString(promptId) && promptId === deliveryId
        : isBoundedChannelDeliveryString(taskId) &&
          typeof firedAt === 'number' &&
          Number.isFinite(firedAt) &&
          deliveryId === `${taskId}:${firedAt}`;
    if (
      !correlationValid ||
      !Object.keys(params).every((key) => allowedKeys.has(key))
    ) {
      throw RequestError.invalidParams(
        undefined,
        'Invalid channel delivery correlation',
      );
    }

    const info: ChannelDeliveryInfo = {
      sessionId,
      deliveryId,
      source,
      target: rawTarget,
      text,
      ...(source === 'prompt' ? { promptId: promptId as string } : {}),
      ...(source === 'scheduled'
        ? { taskId: taskId as string, firedAt: firedAt as number }
        : {}),
    };
    let result: ChannelDeliveryHostResult;
    try {
      result = normalizeChannelDeliveryHostResult(
        await this.onChannelDelivery(info),
      );
    } catch {
      result = {
        status: 'failed',
        code: 'channel_delivery_failed',
        error: 'Channel delivery failed.',
      };
    }
    try {
      entry.events.publish({
        type: 'channel_delivery_result',
        ...(source === 'prompt' ? { promptId: promptId as string } : {}),
        data: {
          sessionId,
          deliveryId,
          source,
          status: result.status,
          ...(source === 'prompt' ? { promptId: promptId as string } : {}),
          ...(source === 'scheduled'
            ? { taskId: taskId as string, firedAt: firedAt as number }
            : {}),
          ...(result.status === 'failed'
            ? { code: result.code, error: result.error }
            : {}),
        },
      });
    } catch {
      // Best-effort: delivery already completed.
      // ベストエフォート: 配信自体は既に完了している（イベント発行の失敗は無視する）。
    }
    return result;
  }

  /**
   * Reverse tool channel (issue #5626, Phase 2) — answer the child's
   * `qwen/control/client_mcp/message` ext-method. The child's session
   * `McpClientManager` calls this when its agent drives a client-hosted
   * (extension) MCP server: `params` carries the advertised `server` name and
   * the JSON-RPC `payload` (initialize / tools/list / tools/call / a
   * notification). We resolve the per-WS-connection sender via the injected
   * `clientMcpSender` lookup, deliver the payload over the daemon WS, and
   * return the correlated response as `{ payload }`.
   *
   * Rejects with ACP `methodNotFound` when no `clientMcpSender` is wired (Mode
   * A / tests can't host a client MCP server), and `invalidParams` when the
   * frame is malformed or the named server is no longer hosted (e.g. the
   * extension disconnected mid-turn) — the agent's `SdkControlClientTransport`
   * surfaces that as a transport error rather than hanging.
   *
   * 日本語
   * 逆方向ツールチャネル（issue #5626, Phase 2）: 子プロセスの `qwen/control/client_mcp/message`
   * 拡張メソッドに応答する。子プロセスのセッションの `McpClientManager` は、エージェントがクライアント
   * ホスト型（拡張機能の）MCP サーバーを操作するときにこれを呼ぶ。`params` には公開されている `server` 名と
   * JSON-RPC の `payload`（initialize / tools/list / tools/call / 通知）が入る。注入された `clientMcpSender`
   * の検索で WS 接続ごとの送信関数を解決し、ペイロードをデーモンの WS 経由で届け、対応する応答を
   * `{ payload }` として返す。
   *
   * `clientMcpSender` が配線されていない場合（Mode A / テストではクライアント MCP サーバーをホストできない）は
   * ACP の `methodNotFound` で、フレームが不正な場合や指定サーバーがもうホストされていない場合（例: ターン途中で
   * 拡張機能が切断された）は `invalidParams` で拒否する。エージェントの `SdkControlClientTransport` は
   * それを、ハングする代わりにトランスポートエラーとして表面化させる。
   */
  private async handleClientMcpMessage(
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (!this.clientMcpSender) {
      throw RequestError.methodNotFound(
        SERVE_CONTROL_EXT_METHODS.clientMcpMessage,
      );
    }
    const server = params['server'];
    if (typeof server !== 'string' || server.length === 0) {
      throw RequestError.invalidParams(
        undefined,
        '`server` must be a non-empty string',
      );
    }
    const payload = params['payload'];
    if (payload === null || typeof payload !== 'object') {
      throw RequestError.invalidParams(
        undefined,
        '`payload` must be a JSON-RPC message object',
      );
    }
    const send = this.clientMcpSender(server);
    if (!send) {
      // The client that hosted this server is gone (WS closed / unregistered).
      // このサーバーをホストしていたクライアントがいなくなった（WS が閉じた／登録解除された）。
      throw RequestError.invalidParams(
        undefined,
        `client-hosted MCP server '${server}' is not currently connected`,
      );
    }
    const sessionId = params['sessionId'];
    if (
      sessionId !== undefined &&
      (typeof sessionId !== 'string' || sessionId.length === 0)
    ) {
      throw RequestError.invalidParams(
        undefined,
        '`sessionId` must be a non-empty string when provided',
      );
    }
    // 【補足】セッション起動中（まだ登録前）の MCP 探索は、sessionId を信頼せずにセッション無しで転送する。
    // それ以外で所有していないセッションを名乗る要求は拒否する。
    const ownsSession =
      typeof sessionId === 'string' && this.ownsSession(sessionId);
    if (
      typeof sessionId === 'string' &&
      !ownsSession &&
      !this.hasSessionSpawnInFlight()
    ) {
      throw RequestError.invalidParams(
        undefined,
        `Session not owned by this channel: ${sessionId}`,
      );
    }
    if (typeof sessionId === 'string' && !ownsSession) {
      writeStderrLine(
        `[demux] session=${sessionId} type=client_mcp_message action=forwarded_without_session reason=session_registration_pending`,
      );
    }
    const response = await send(
      payload,
      typeof sessionId === 'string' && ownsSession ? { sessionId } : undefined,
    );
    return { payload: response as Record<string, unknown> };
  }

  /**
   * Handle the `create_sub_session` tool's request: validate, then forward to
   * the daemon-host `onCreateSubSession` callback (which spawns a fresh
   * top-level sub-session and, for `'first-turn'`, waits for its first turn and
   * returns the result). No host wired → `methodNotFound`, which the tool
   * surfaces as "daemon-only".
   *
   * 日本語
   * `create_sub_session` ツールの要求を処理する: 検証してから、デーモンホストの `onCreateSubSession`
   * コールバック（新しいトップレベルのサブセッションを起動し、`'first-turn'` の場合は最初のターンを待って
   * 結果を返す）に転送する。ホストが配線されていなければ `methodNotFound` となり、ツールはそれを
   * 「デーモン専用」と表示する。
   * 【補足】検証項目: prompt の長さ（スケジュールタスク実行はヘッダー分の余裕あり）、completion の値、
   * name の長さ、workspace と workspaceGeneration（承認時に得た 36 文字の UUID）の組、requiresYolo /
   * requiresAutoMode は名前付きワークスペースのみ、sessionId・model・groupId の組み合わせ制約など。
   */
  private async handleCreateSubSession(
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (!this.onCreateSubSession) {
      throw RequestError.methodNotFound(
        SERVE_CONTROL_EXT_METHODS.createSubSession,
      );
    }
    const prompt = params['prompt'];
    if (typeof prompt !== 'string' || prompt.length === 0) {
      throw RequestError.invalidParams(
        undefined,
        '`prompt` must be a non-empty string',
      );
    }
    const source = parseSessionSource(params['sourceType'], params['sourceId']);
    if ('error' in source) {
      throw RequestError.invalidParams(undefined, source.error);
    }
    if (
      source.sourceType !== undefined &&
      source.sourceType !== SCHEDULED_TASK_RUN_SOURCE_TYPE
    ) {
      throw RequestError.invalidParams(
        undefined,
        '`sourceType` is not settable on a sub-session',
      );
    }
    const promptLimit = isScheduledTaskRunSource(source)
      ? MAX_SUB_SESSION_PROMPT_CHARS + SCHEDULED_TASK_RUN_CONTEXT_HEADROOM_CHARS
      : MAX_SUB_SESSION_PROMPT_CHARS;
    // The child is a separate process; this is a trust boundary. Without a cap
    // it can hand the daemon a multi-MB string to deserialize, copy for the
    // display name, and dispatch into a new session. Same ceiling the
    // scheduled-task REST route applies to the prompts it accepts.
    // 子は別プロセスなので、ここは信頼境界。上限が無いと、子はデーモンに数 MB の文字列を渡して
    // デシリアライズさせ、表示名のためにコピーさせ、新しいセッションへ送らせることができてしまう。
    // スケジュールタスクの REST ルートが受け付けるプロンプトに適用するのと同じ上限を使う。
    if (prompt.length > promptLimit) {
      throw RequestError.invalidParams(
        undefined,
        `\`prompt\` exceeds the ${promptLimit}-character limit`,
      );
    }
    const completion = params['completion'];
    if (completion !== 'sent' && completion !== 'first-turn') {
      throw RequestError.invalidParams(
        undefined,
        "`completion` must be 'sent' or 'first-turn'",
      );
    }
    const name = params['name'];
    if (typeof name === 'string' && name.length > MAX_SUB_SESSION_NAME_CHARS) {
      throw RequestError.invalidParams(
        undefined,
        `\`name\` exceeds the ${MAX_SUB_SESSION_NAME_CHARS}-character limit`,
      );
    }
    const callerSessionId = this.requireSubSessionCaller(params);
    const workspace = params['workspace'];
    const workspaceGeneration = params['workspaceGeneration'];
    const requiresYolo = params['requiresYolo'];
    const requiresAutoMode = params['requiresAutoMode'];
    if (
      workspace !== undefined &&
      (!isSubSessionWorkspaceSelector(workspace) ||
        isScheduledTaskRunSource(source))
    ) {
      throw RequestError.invalidParams(
        undefined,
        `\`workspace\` must be a non-empty string of at most ${MAX_SUB_SESSION_WORKSPACE_CHARS} characters without control characters, and is not supported for scheduled-task runs`,
      );
    }
    if (
      workspace === undefined
        ? workspaceGeneration !== undefined
        : typeof workspaceGeneration !== 'string' ||
          workspaceGeneration.length !== 36
    ) {
      throw RequestError.invalidParams(
        undefined,
        'Named sub-sessions require a workspace generation from approval',
      );
    }
    if (
      requiresYolo !== undefined &&
      (requiresYolo !== true || workspace === undefined)
    ) {
      throw RequestError.invalidParams(
        undefined,
        '`requiresYolo` is only supported for named workspaces and must be true',
      );
    }
    if (
      requiresAutoMode !== undefined &&
      (requiresAutoMode !== true || workspace === undefined)
    ) {
      throw RequestError.invalidParams(
        undefined,
        '`requiresAutoMode` is only supported for named workspaces and must be true',
      );
    }
    const sessionId = params['sessionId'];
    if (
      sessionId !== undefined &&
      (!isValidCronTaskRoutingId(sessionId) ||
        isScheduledTaskRunSource(source) ||
        params['model'] !== undefined ||
        params['name'] !== undefined)
    ) {
      throw RequestError.invalidParams(
        undefined,
        `\`sessionId\` must be a non-empty string of at most ${MAX_CRON_TASK_ROUTING_ID_LENGTH} characters without control characters, and cannot be combined with \`model\`, \`name\` or a scheduled-task run`,
      );
    }
    const model = params['model'];
    const groupId = params['groupId'];
    if (model !== undefined && !isValidCronTaskRoutingId(model)) {
      throw RequestError.invalidParams(
        undefined,
        `\`model\` must be a non-empty string of at most ${MAX_CRON_TASK_ROUTING_ID_LENGTH} characters without control characters`,
      );
    }
    if (
      groupId !== undefined &&
      (!isScheduledTaskRunSource(source) || !isValidCronTaskRoutingId(groupId))
    ) {
      throw RequestError.invalidParams(
        undefined,
        `\`groupId\` must be a non-empty string of at most ${MAX_CRON_TASK_ROUTING_ID_LENGTH} characters without control characters and is only supported for scheduled-task runs`,
      );
    }
    const result = await this.onCreateSubSession({
      prompt,
      completion,
      ...(typeof model === 'string' ? { model } : {}),
      ...(typeof groupId === 'string' ? { groupId } : {}),
      ...(typeof name === 'string' && name.length > 0 ? { name } : {}),
      ...(typeof workspace === 'string' &&
      typeof workspaceGeneration === 'string'
        ? {
            workspace,
            workspaceGeneration,
            ...(requiresYolo === true ? { requiresYolo } : {}),
            ...(requiresAutoMode === true ? { requiresAutoMode } : {}),
          }
        : {}),
      ...(typeof sessionId === 'string' ? { sessionId } : {}),
      ...source,
      callerSessionId,
    });
    return {
      sessionId: result.sessionId,
      ...(result.workspaceCwd !== undefined
        ? { workspaceCwd: result.workspaceCwd }
        : {}),
      ...(result.result !== undefined ? { result: result.result } : {}),
      ...(result.stopReason !== undefined
        ? { stopReason: result.stopReason }
        : {}),
      ...(result.parentSessionPersisted !== undefined
        ? { parentSessionPersisted: result.parentSessionPersisted }
        : {}),
      ...(result.taskId !== undefined ? { taskId: result.taskId } : {}),
    };
  }

  // 【補足】サブセッション関連の要求で、呼び出し元セッション ID がこのチャネルの所有するセッションか検証して返す。
  // 他チャネルのセッションになりすましてサブセッションを作らせないための確認。
  private requireSubSessionCaller(params: Record<string, unknown>): string {
    const callerSessionId = params['callerSessionId'];
    if (
      typeof callerSessionId !== 'string' ||
      callerSessionId.length === 0 ||
      !this.ownsSession(callerSessionId)
    ) {
      throw RequestError.invalidParams(
        undefined,
        '`callerSessionId` is required and must name a session owned by this connection',
      );
    }
    return callerSessionId;
  }

  // 【補足】エージェント（cron_create ツール等）が「現在のセッション」にスケジュールタスクを作る要求。
  // - 呼び出し元セッションの所有、cron / prompt / gate の長さ、recurring の型を検証。
  // - 呼び出し元がアクティブなプロンプトを所有していること、サブセッションや外部ソース由来のセッションでないことを確認。
  // - ホストのハンドラには assertCallerPromptActive を渡し、非同期処理の途中でも「まだ同じプロンプトが
  //   アクティブか」を再確認できるようにしている（ターン終了後に作成が確定するのを防ぐ）。
  // - ホスト由来のエラーは preserveScheduledTaskCreateErrorOverAcp で ACP エラーに変換する。
  private async handleCreateCurrentSessionScheduledTask(
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (!this.onCreateCurrentSessionScheduledTask) {
      throw RequestError.methodNotFound(
        SERVE_CONTROL_EXT_METHODS.createCurrentSessionScheduledTask,
      );
    }
    const callerSessionId = params['callerSessionId'];
    const promptId = params['promptId'];
    const cron = params['cron'];
    const prompt = params['prompt'];
    const recurring = params['recurring'];
    if (
      typeof callerSessionId !== 'string' ||
      callerSessionId.length === 0 ||
      !this.ownsSession(callerSessionId)
    ) {
      throw RequestError.invalidParams(
        undefined,
        '`callerSessionId` must name a session owned by this connection',
      );
    }
    if (typeof promptId !== 'string' || promptId.length === 0) {
      throw RequestError.invalidParams(
        undefined,
        '`promptId` must be a non-empty string',
      );
    }
    if (
      typeof cron !== 'string' ||
      cron.length === 0 ||
      cron.length > MAX_SCHEDULED_TASK_CRON_CHARS
    ) {
      throw RequestError.invalidParams(
        undefined,
        `\`cron\` must be a non-empty string within the ${MAX_SCHEDULED_TASK_CRON_CHARS}-character limit`,
      );
    }
    if (
      typeof prompt !== 'string' ||
      prompt.length === 0 ||
      prompt.length > MAX_SCHEDULED_TASK_PROMPT_CHARS
    ) {
      throw RequestError.invalidParams(
        undefined,
        `\`prompt\` must be non-empty and within the ${MAX_SCHEDULED_TASK_PROMPT_CHARS}-character limit`,
      );
    }
    if (typeof recurring !== 'boolean') {
      throw RequestError.invalidParams(
        undefined,
        '`recurring` must be a boolean',
      );
    }
    // Shape only: the daemon route validates the command itself with the
    // same rule `cron_create` applies.
    // ここでは形だけを検証する。コマンド自体は、デーモンのルートが `cron_create` と同じ規則で検証する。
    const gate = params['gate'];
    if (
      gate !== undefined &&
      (typeof gate !== 'string' ||
        gate.trim().length === 0 ||
        gate.length > MAX_CRON_GATE_CHARS)
    ) {
      throw RequestError.invalidParams(
        undefined,
        `\`gate\` must be a non-empty string within the ${MAX_CRON_GATE_CHARS}-character limit`,
      );
    }

    const entry = this.resolveEntry(callerSessionId);
    if (
      !entry ||
      entry.sessionId !== callerSessionId ||
      !ownsActivePrompt(entry, promptId)
    ) {
      throw RequestError.invalidParams(
        undefined,
        'The caller session does not own the active prompt',
      );
    }
    if (
      entry.parentSessionId !== undefined ||
      entry.sourceId !== undefined ||
      (entry.sourceType !== undefined && entry.sourceType !== 'default')
    ) {
      throw RequestError.invalidParams(
        undefined,
        'The caller session source cannot own a scheduled task',
      );
    }

    const result = await this.onCreateCurrentSessionScheduledTask({
      callerSessionId,
      promptId,
      cron,
      prompt,
      recurring,
      ...(gate !== undefined ? { gate } : {}),
      assertCallerPromptActive: () => {
        const currentEntry = this.resolveEntry(callerSessionId);
        if (
          currentEntry !== entry ||
          !ownsActivePrompt(currentEntry, promptId)
        ) {
          throw RequestError.invalidParams(
            undefined,
            'The caller session no longer owns the active prompt',
          );
        }
      },
    }).catch((error: unknown) =>
      preserveScheduledTaskCreateErrorOverAcp(error),
    );
    if (
      typeof result.id !== 'string' ||
      result.id.length === 0 ||
      typeof result.cron !== 'string' ||
      result.cron.length === 0
    ) {
      throw RequestError.internalError(
        undefined,
        'Scheduled-task host returned an invalid result',
      );
    }
    return {
      id: result.id,
      cron: result.cron,
      ...(result.gate !== undefined ? { gate: result.gate } : {}),
    };
  }

  // 【補足】Live 機能: 画面のコンテキスト（前面アプリ名・ウィンドウタイトル・アクセシビリティテキスト・
  // スクリーンショットのパス）を取得する要求。ホストの結果も長さを検証してから子に返す。
  private async handleLiveScreenContextCapture(
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const handler = this.getLiveScreenContextCaptureHandler();
    if (!handler) {
      throw RequestError.methodNotFound(
        SERVE_CONTROL_EXT_METHODS.liveCaptureScreenContext,
      );
    }
    const callerSessionId = params['callerSessionId'];
    if (
      typeof callerSessionId !== 'string' ||
      callerSessionId.length === 0 ||
      !this.ownsSession(callerSessionId)
    ) {
      throw RequestError.invalidParams(
        undefined,
        '`callerSessionId` is required and must name a session owned by this connection',
      );
    }
    const result = await handler({ callerSessionId });
    if (
      result.appName.length === 0 ||
      result.appName.length > 512 ||
      (result.windowTitle !== undefined && result.windowTitle.length > 2_048) ||
      result.accessibilityText.length > MAX_LIVE_SCREEN_CONTEXT_TEXT_CHARS ||
      result.screenshotPath.length === 0 ||
      result.screenshotPath.length > 4_096
    ) {
      throw RequestError.internalError(undefined, 'Invalid Appshot result.');
    }
    return {
      appName: result.appName,
      ...(result.windowTitle ? { windowTitle: result.windowTitle } : {}),
      accessibilityText: result.accessibilityText,
      screenshotPath: result.screenshotPath,
    };
  }

  // 【補足】Live 機能: 許可されたタスク系ツール（LIVE_TASK_TOOL_NAMES）の実行要求をホストへ中継する。
  // `(typeof LIVE_TASK_TOOL_NAMES)[number]` は「配列定数の要素型」を取り出す TS の型演算（文字列リテラルのユニオン）。
  private async handleLiveTaskTool(
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const handler = this.getLiveTaskToolRequestHandler();
    if (!handler) {
      throw RequestError.methodNotFound(SERVE_CONTROL_EXT_METHODS.liveTaskTool);
    }
    const callerSessionId = params['callerSessionId'];
    const name = params['name'];
    const args = params['arguments'];
    if (
      typeof callerSessionId !== 'string' ||
      callerSessionId.length === 0 ||
      !this.ownsSession(callerSessionId) ||
      typeof name !== 'string' ||
      !LIVE_TASK_TOOL_NAMES.includes(
        name as (typeof LIVE_TASK_TOOL_NAMES)[number],
      ) ||
      typeof args !== 'object' ||
      args === null ||
      Array.isArray(args)
    ) {
      throw RequestError.invalidParams(
        undefined,
        'Invalid Live task-tool request.',
      );
    }
    return handler({
      callerSessionId,
      name: name as (typeof LIVE_TASK_TOOL_NAMES)[number],
      arguments: args as Record<string, unknown>,
    });
  }

  // 【補足】Live 機能: エージェントからユーザーへの音声読み上げ等のメッセージ送信要求。
  // ハンドラが false を返したときだけ accepted: false とする。
  private async handleLiveSpeakToUser(
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const handler = this.getLiveSpeakToUserHandler();
    if (!handler) {
      throw RequestError.methodNotFound(
        SERVE_CONTROL_EXT_METHODS.liveSpeakToUser,
      );
    }
    const callerSessionId = params['callerSessionId'];
    const message = params['message'];
    if (
      typeof callerSessionId !== 'string' ||
      callerSessionId.length === 0 ||
      !this.ownsSession(callerSessionId) ||
      typeof message !== 'string' ||
      message.trim().length === 0 ||
      message.length > MAX_LIVE_SPEAK_TO_USER_MESSAGE_CHARS
    ) {
      throw RequestError.invalidParams(
        undefined,
        'Invalid Live speak-to-user request.',
      );
    }
    const delivered = await handler({ callerSessionId, message });
    return { accepted: delivered !== false };
  }

  /**
   * Handle child->bridge ACP `extNotification` calls. Recognized methods are
   * `qwen/notify/session/model-update`,
   * `qwen/notify/session/mode-update`,
   * `qwen/notify/session/title-update` (auto/in-process session titles),
   * `qwen/notify/session/recording-degraded`,
   * `qwen/notify/session/prompt-suggestion` (followup assist),
   * `qwen/notify/session/artifact-event` (hook artifacts),
   * `qwen/notify/session/terminal-sequence`,
   * `qwen/notify/session/pr-binding` (shell-detected `gh pr create`
   * bindings — catalog mark only, the child persists the sidecar), and
   * `_qwencode/end_turn` (background-notification and goal turns), and
   * `qwen/notify/session/mcp-changed`,
   * `qwen/notify/session/mcp-budget-event`,
   * `qwen/notify/session/mod-log` (a Mod's log line) — each translated into a
   * session-scoped SSE frame. Unknown methods are dropped silently for
   * forward-compat.
   *
   * 日本語
   * 子 → ブリッジの ACP `extNotification`（応答不要の通知）を処理する。認識するメソッドは
   * `qwen/notify/session/model-update`、`qwen/notify/session/mode-update`、
   * `qwen/notify/session/title-update`（自動／インプロセスのセッションタイトル）、
   * `qwen/notify/session/recording-degraded`、`qwen/notify/session/prompt-suggestion`（フォローアップ支援）、
   * `qwen/notify/session/artifact-event`（フックによるアーティファクト）、`qwen/notify/session/terminal-sequence`、
   * `qwen/notify/session/pr-binding`（シェルで検出した `gh pr create` の紐づけ。カタログの更新印のみで、
   * サイドカーファイルは子が永続化する）、`_qwencode/end_turn`（バックグラウンド通知ターンと Goal ターン）、
   * `qwen/notify/session/mcp-changed`、`qwen/notify/session/mcp-budget-event`、
   * `qwen/notify/session/mod-log`（Mod のログ行）。それぞれをセッション単位の SSE フレームに変換する。
   * 未知のメソッドは前方互換性のため黙って捨てる。
   * 【注意: 実装との差異】実装は上記以外にも `qwen/notify/session/sources-changed`、active-work 通知、
   * `_qwencode/start_turn`（Goal ターン開始）、`qwen/notify/session/generation/event`、
   * `qwen/notify/workspace/generation/event`、`qwen/notify/session/last-user-prompt` なども扱う。
   * また generation 系イベントは SSE ではなくブリッジ専用キュー（onGenerationEvent 等）へ送られる。
   */
  async extNotification(
    method: string,
    params: Record<string, unknown>,
  ): Promise<void> {
    const notificationSessionId = params['sessionId'];
    if (
      typeof notificationSessionId === 'string' &&
      this.abandonedRestoreIds.has(notificationSessionId)
    ) {
      return;
    }
    // 【補足】MCP サーバー構成の変更 → 設定変更イベントとして SSE へ通知（クライアントが MCP 一覧を再取得する）。
    if (method === 'qwen/notify/session/mcp-changed') {
      const sessionId = params['sessionId'];
      if (typeof sessionId !== 'string' || !this.ownsSession(sessionId)) return;
      const entry = this.resolveEntry(sessionId);
      if (!entry) return;
      entry.events.publish({
        type: 'settings_changed',
        data: { key: 'mcp' },
      });
      return;
    }
    // 【補足】セッションのソース（参照資料等）のリビジョン変更通知。
    if (method === 'qwen/notify/session/sources-changed') {
      const sessionId = params['sessionId'];
      const revision = params['revision'];
      if (
        typeof sessionId !== 'string' ||
        typeof revision !== 'number' ||
        !Number.isSafeInteger(revision) ||
        revision < 0 ||
        !this.ownsSession(sessionId)
      )
        return;
      const entry = this.resolveEntry(sessionId);
      if (!entry) return;
      entry.events.publish({
        type: 'source_changed',
        data: { sessionId, revision },
      });
      return;
    }
    if (method === ACTIVE_WORK_NOTIFICATION_METHOD) {
      const snapshot = parseActiveWorkSnapshot(params);
      // 【補足】検証に失敗したスナップショット（undefined）は丸ごと無視する（parseActiveWorkSnapshot の説明参照）。
      if (snapshot) {
        // Retain rows while a Session is registering so the bridge can apply
        // a report that races the newSession response.
        // セッション登録中は行を残しておく。そうすれば、newSession の応答と競合して届いた報告も
        // ブリッジが適用できる。
        this.onActiveWork?.({
          v: ACTIVE_WORK_HEARTBEAT_VERSION,
          seq: snapshot.seq,
          sessions: snapshot.sessions.filter(
            (session) =>
              this.ownsSession(session.sessionId) ||
              this.hasSessionSpawnInFlight(),
          ),
        });
      }
      return;
    }
    if (method === '_qwencode/start_turn') {
      const sessionId = params['sessionId'];
      if (
        typeof sessionId !== 'string' ||
        sessionId.length === 0 ||
        params['source'] !== 'goal'
      ) {
        return;
      }
      // 【補足】Goal ターン開始の通知（extMethod 側の start_turn はバックグラウンド通知用で別物）。
      // 別の turnId の Goal ターンが残っていれば先にクリアしてから、新しい Goal ターンを記録する。
      const entry = this.resolveEntry(sessionId);
      if (!entry || !this.ownsSession(sessionId)) return;
      const turnId = params['turnId'];
      const goalTurnId =
        typeof turnId === 'string' && turnId.length > 0 && turnId.length <= 256
          ? turnId
          : undefined;
      if (entry.goalTurnId !== goalTurnId) clearGoalTurn(entry, this.mediator);
      entry.goalTurnActive = true;
      entry.goalTurnId = goalTurnId;
      this.onGoalTurnStart?.(sessionId);
      return;
    }
    // 【補足】子プロセス主導ターン（Goal / バックグラウンド通知）の終了通知。
    // Goal の場合は状態をクリアして turn_complete を発行、バックグラウンドの場合は finishBackgroundTurn() に委ねる。
    if (method === '_qwencode/end_turn') {
      const sessionId = params['sessionId'];
      if (typeof sessionId !== 'string' || sessionId.length === 0) return;
      const entry = this.resolveEntry(sessionId);
      if (!entry || !this.ownsSession(sessionId)) return;
      const reason = params['reason'];
      const source = params['source'];
      const turnId = params['turnId'];
      const retiringGoal =
        typeof turnId === 'string' && turnId === entry.retiringGoalTurnId;
      // A malformed Goal terminal must not pin future loads to live replay
      // or strand the queue when its turn_complete cannot be published.
      // 不正な形式の Goal 終了通知であっても、turn_complete を発行できないせいで将来の読み込みを
      // ライブリプレイに固定したり、キューを立ち往生させたりしてはならない。
      // 【補足】そのため reason 等の検証より「前に」Goal 状態のクリアと onAutomaticTurnEnded を実行している。
      if (source === 'goal' && !retiringGoal) {
        if (turnId !== entry.goalTurnId) return;
        clearGoalTurn(entry, this.mediator);
        this.onAutomaticTurnEnded?.(sessionId);
      }
      if (
        typeof reason !== 'string' ||
        reason.length === 0 ||
        reason.length > 128 ||
        (source !== 'background_notification' && source !== 'goal')
      ) {
        return;
      }
      if (source === 'goal') {
        const promptId = params['promptId'];
        if (
          typeof promptId !== 'string' ||
          promptId.length === 0 ||
          promptId.length > 256
        ) {
          return;
        }
        if (retiringGoal) delete entry.retiringGoalTurnId;
        entry.events.publish({
          type: 'turn_complete',
          promptId,
          data: { sessionId, stopReason: reason, promptId },
        });
        return;
      }
      if (turnId !== undefined) {
        if (
          typeof turnId !== 'string' ||
          entry.backgroundTurn?.turnId !== turnId
        )
          return;
        this.finishBackgroundTurn(sessionId, turnId, reason);
        return;
      }
      if (entry.backgroundTurn) return;
      entry.events.publish({
        type: 'background_notification_turn_complete',
        data: { sessionId, reason },
      });
      return;
    }
    // 【補足】要求単位の生成イベント（started / thinking / reset / delta）。SSE ではなく
    // onGenerationEvent 経由でブリッジ専用キューへ渡す。delta は seq（連番）と text を持つストリーミング断片。
    if (method === 'qwen/notify/session/generation/event') {
      const sessionId = params['sessionId'];
      const requestId = params['requestId'];
      const event = params['event'];
      if (
        params['v'] !== 1 ||
        typeof sessionId !== 'string' ||
        typeof requestId !== 'string' ||
        !event ||
        typeof event !== 'object' ||
        Array.isArray(event)
      ) {
        return;
      }
      const record = event as Record<string, unknown>;
      if (record['type'] === 'started') {
        const model = record['model'];
        const modelSource = record['modelSource'];
        if (
          typeof model !== 'string' ||
          (modelSource !== 'fast' && modelSource !== 'main')
        ) {
          return;
        }
        this.onGenerationEvent?.(sessionId, {
          type: 'started',
          requestId,
          model,
          modelSource,
        });
        return;
      }
      if (record['type'] === 'thinking') {
        this.onGenerationEvent?.(sessionId, {
          type: 'thinking',
          requestId,
        });
        return;
      }
      if (record['type'] === 'reset') {
        this.onGenerationEvent?.(sessionId, { type: 'reset', requestId });
        return;
      }
      if (record['type'] === 'delta') {
        const seq = record['seq'];
        const text = record['text'];
        if (
          typeof seq !== 'number' ||
          !Number.isSafeInteger(seq) ||
          seq < 0 ||
          typeof text !== 'string' ||
          text.length === 0
        ) {
          return;
        }
        this.onGenerationEvent?.(sessionId, {
          type: 'delta',
          requestId,
          seq,
          text,
        });
        return;
      }
      return;
    }
    // 【補足】セッションに属さないワークスペース単位の生成イベント。requestId で識別される。
    if (method === 'qwen/notify/workspace/generation/event') {
      const requestId = params['requestId'];
      const event = params['event'];
      if (
        params['v'] !== 1 ||
        typeof requestId !== 'string' ||
        !event ||
        typeof event !== 'object' ||
        Array.isArray(event)
      ) {
        return;
      }
      const record = event as Record<string, unknown>;
      if (record['type'] === 'started') {
        const model = record['model'];
        const modelSource = record['modelSource'];
        if (
          typeof model !== 'string' ||
          (modelSource !== 'fast' && modelSource !== 'main')
        ) {
          return;
        }
        this.onWorkspaceGenerationEvent?.({
          type: 'started',
          requestId,
          model,
          modelSource,
        });
        return;
      }
      if (record['type'] === 'thinking') {
        this.onWorkspaceGenerationEvent?.({ type: 'thinking', requestId });
        return;
      }
      if (record['type'] === 'delta') {
        const seq = record['seq'];
        const text = record['text'];
        if (
          typeof seq !== 'number' ||
          !Number.isSafeInteger(seq) ||
          seq < 0 ||
          typeof text !== 'string' ||
          text.length === 0
        ) {
          return;
        }
        this.onWorkspaceGenerationEvent?.({
          type: 'delta',
          requestId,
          seq,
          text,
        });
        return;
      }
      return;
    }
    if (method === 'qwen/notify/session/model-update') {
      this.handleInSessionModelUpdate(params);
      return;
    }
    if (method === 'qwen/notify/session/mode-update') {
      this.handleInSessionModeUpdate(params);
      return;
    }
    // 【補足】最後のユーザープロンプトの時刻通知。timestamp は null か、正規の ISO 8601 文字列のみ受け付ける
    // （toISOString() の往復で一致するかを確認して、表記揺れや不正値を排除）。
    if (method === 'qwen/notify/session/last-user-prompt') {
      const sessionId = params['sessionId'];
      const timestamp = params['timestamp'];
      if (
        params['v'] !== 1 ||
        typeof sessionId !== 'string' ||
        (timestamp !== null &&
          (typeof timestamp !== 'string' ||
            !Number.isFinite(Date.parse(timestamp)) ||
            new Date(timestamp).toISOString() !== timestamp))
      )
        return;
      const entry = this.resolveEntry(sessionId);
      if (!entry || !this.ownsSession(sessionId)) return;
      // 【補足】記録に失敗しても finally でカタログ変更の印は必ず付ける。
      try {
        await this.onLastUserPromptRecorded?.(entry, timestamp ?? undefined);
      } finally {
        this.onSessionCatalogChanged?.();
      }
      return;
    }
    if (method === 'qwen/notify/session/title-update') {
      // Child-side title updates (auto-generated titles land in the child's
      // chat recording — the bridge never sees the write) are rebroadcast as
      // the canonical `session_metadata_updated` envelope, the same event
      // manual HTTP renames publish, so clients have ONE signal for
      // "this session's name changed".
      // 子プロセス側のタイトル更新（自動生成タイトルは子のチャット記録に書かれ、ブリッジはその書き込みを
      // 見ない）を、正規の `session_metadata_updated` エンベロープとして再配信する。これは手動の HTTP
      // リネームが発行するのと同じイベントなので、クライアントは「このセッションの名前が変わった」を
      // 1 つのシグナルで扱える。
      const sessionId = params['sessionId'];
      const title = params['title'];
      if (typeof sessionId !== 'string' || typeof title !== 'string' || !title)
        return;
      const entry = this.resolveEntry(sessionId);
      if (!entry) return;
      // The child appends the automatic title as a `custom_title` record to
      // the session's JSONL — the same file the persisted catalog scan reads
      // — before notifying, so this is a daemon-observed catalog change. The
      // live-state route invalidates the catalog cache when it first exposes
      // the bumped revision, so the next full-catalog reload serves this
      // title. Mark before the SSE publish so the revision never trails the
      // client-visible event.
      // 子は通知の前に、自動タイトルを `custom_title` レコードとしてセッションの JSONL（永続化カタログの
      // 走査が読むのと同じファイル）に追記する。したがってこれはデーモンが観測したカタログ変更である。
      // ライブ状態ルートは、繰り上がったリビジョンを最初に公開する時点でカタログキャッシュを無効化するので、
      // 次のカタログ全体の再読み込みでこのタイトルが返される。リビジョンがクライアントに見えるイベントより
      // 遅れないよう、SSE 発行の前に印を付ける。
      this.onSessionCatalogChanged?.();
      try {
        entry.events.publish({
          type: 'session_metadata_updated',
          data: {
            sessionId,
            displayName: title,
            ...(typeof params['titleSource'] === 'string'
              ? { titleSource: params['titleSource'] }
              : {}),
          },
        });
      } catch {
        /* bus already closed */
        // バスは既に閉じている（無視してよい）。
      }
      return;
    }
    if (method === 'qwen/notify/session/pr-binding') {
      // The child persists the PR sidecar itself (the daemon never sees the
      // write); this notification only carries the catalog-clock mark so
      // version-watching clients refetch the catalog that now includes the
      // binding — the same propagation automatic title updates use. Validate
      // the payload anyway: sessionId becomes a log/lookup key and the url a
      // rendered link target on other consumers of this channel.
      // 子は PR のサイドカーを自分で永続化する（デーモンはその書き込みを見ない）。この通知はカタログ時計の
      // 更新印を運ぶだけで、バージョンを監視しているクライアントは紐づけを含むカタログを再取得する
      // （自動タイトル更新と同じ伝播方法）。それでもペイロードは検証する: sessionId はログや検索のキーになり、
      // url はこのチャネルの他の利用者でリンク先として描画されるため。
      const sessionId = params['sessionId'];
      const pr = params['pr'];
      if (
        params['v'] !== 1 ||
        typeof sessionId !== 'string' ||
        sessionId.length === 0 ||
        pr === null ||
        typeof pr !== 'object' ||
        Array.isArray(pr)
      ) {
        return;
      }
      const record = pr as Record<string, unknown>;
      const number = record['number'];
      const url = record['url'];
      if (
        typeof number !== 'number' ||
        !Number.isInteger(number) ||
        number <= 0 ||
        typeof url !== 'string' ||
        url.length === 0 ||
        url.length > SESSION_PR_URL_MAX_LENGTH ||
        !/^https?:\/\//i.test(url) ||
        // Mirrors the bridge's hasControlCharacter: the url lands in an
        // audit line, so control characters would forge log lines.
        // ブリッジの hasControlCharacter と同じ判定: url は監査ログの行に入るので、制御文字があると
        // ログ行を偽造できてしまう。
        Array.from(url).some((character) => {
          const code = character.charCodeAt(0);
          return code <= 31 || code === 127;
        })
      ) {
        return;
      }
      const entry = this.resolveEntry(sessionId);
      if (!entry || !this.ownsSession(sessionId)) return;
      this.onSessionCatalogChanged?.();
      return;
    }
    if (method === 'qwen/notify/session/goal-changed') {
      // The child persists the goal sidecar itself; this notification is a
      // pure catalog-clock mark so version-watching clients refetch the
      // marker — the same propagation pr-binding uses. No projection values
      // travel here: the sidecar on disk is the catalog's single source.
      // 子は Goal のサイドカーを自分で永続化する。この通知は純粋なカタログ時計の更新印で、バージョンを
      // 監視しているクライアントがマーカーを再取得する（pr-binding と同じ伝播方法）。投影する値はここでは
      // 運ばない: ディスク上のサイドカーがカタログの唯一の情報源である。
      const sessionId = params['sessionId'];
      if (
        params['v'] !== 1 ||
        typeof sessionId !== 'string' ||
        sessionId.length === 0
      ) {
        return;
      }
      const entry = this.resolveEntry(sessionId);
      if (!entry || !this.ownsSession(sessionId)) return;
      this.onSessionCatalogChanged?.();
      return;
    }
    // 【補足】子プロセスのセッション記録（JSONL 書き込み）が失敗したことの通知。
    // エントリに recordingDegraded を立て、`session_recording_degraded` イベントとして配信する
    // （エントリ未登録なら publishExtNotification が早期バッファに積む）。
    if (method === 'qwen/notify/session/recording-degraded') {
      const sessionId = params['sessionId'];
      if (
        params['v'] !== 1 ||
        typeof sessionId !== 'string' ||
        sessionId.length === 0 ||
        params['reason'] !== 'write_failed'
      ) {
        writeStderrLine(
          `[demux] session=${typeof sessionId === 'string' ? sessionId : '<missing>'} type=session_recording_degraded action=dropped reason=malformed`,
        );
        return;
      }
      const entry = this.resolveEntry(sessionId);
      if (entry && !this.ownsSession(sessionId)) {
        writeStderrLine(
          `[demux] session=${sessionId} type=session_recording_degraded action=dropped reason=session_not_owned`,
        );
        return;
      }
      if (entry) entry.recordingDegraded = true;
      this.publishExtNotification(sessionId, 'session_recording_degraded', {
        sessionId,
        reason: 'write_failed',
      });
      return;
    }
    if (method === 'qwen/notify/session/mod-log') {
      const { sessionId, plugin, text } = params;
      if (
        typeof sessionId !== 'string' ||
        typeof plugin !== 'string' ||
        typeof text !== 'string' ||
        !this.ownsSession(sessionId)
      )
        return;
      this.publishExtNotification(sessionId, 'mod_log', {
        sessionId,
        plugin,
        text,
      });
      return;
    }
    if (method === 'qwen/notify/session/prompt-suggestion') {
      const sessionId = params['sessionId'];
      const suggestion = params['suggestion'];
      const promptId = params['promptId'];
      if (
        typeof sessionId !== 'string' ||
        typeof suggestion !== 'string' ||
        suggestion.length === 0 ||
        suggestion.length > MAX_SUGGESTION_LENGTH ||
        typeof promptId !== 'string'
      ) {
        writeStderrLine(
          `[demux] session=${typeof sessionId === 'string' ? sessionId : '<missing>'} type=prompt_suggestion action=dropped reason=malformed`,
        );
        return;
      }
      const entry = this.resolveEntry(sessionId);
      if (!entry) return;
      // This child-generated promptId identifies a persisted history turn, not
      // the daemon's admitted HTTP prompt UUID. Keep it in the legacy payload
      // and do not promote it to the envelope correlation field.
      // この子が生成した promptId は永続化された履歴のターンを識別するもので、デーモンが受理した HTTP
      // プロンプトの UUID ではない。従来のペイロード内に留め、エンベロープの相関フィールド（promptId）には
      // 昇格させない。
      entry.events.publish({
        type: 'followup_suggestion',
        data: { sessionId, suggestion, promptId },
      });
      return;
    }
    if (method === 'qwen/notify/session/terminal-sequence') {
      const sessionId = params['sessionId'];
      if (typeof sessionId !== 'string') return;
      // 【補足】分割代入＋レスト構文で v と sessionId を除いた残り（rest）を取り出す。
      // `void _v;` は「未使用変数」の lint エラーを避けるためのイディオム。
      const { v: _v, sessionId: _sid, ...rest } = params;
      void _v;
      void _sid;
      this.publishExtNotification(sessionId, 'terminal_sequence', rest, true);
      return;
    }
    if (method === 'qwen/notify/session/artifact-event') {
      await this.handleArtifactEvent(params);
      return;
    }
    // 【補足】ここまでに該当しない未知のメソッドは黙って捨てる（前方互換）。最後に MCP 予算イベントを処理する。
    if (method !== 'qwen/notify/session/mcp-budget-event') return;
    const sessionId = params['sessionId'];
    if (typeof sessionId !== 'string') return;
    const kind = params['kind'];
    let type: string;
    if (kind === 'budget_warning') {
      type = 'mcp_budget_warning';
    } else if (kind === 'refused_batch') {
      type = 'mcp_child_refused_batch';
    } else {
      return;
    }
    // Strip the routing fields (`v`, `sessionId`, `kind`) from the
    // outbound `data` payload — the SSE frame already carries `v` at
    // the envelope level (`EVENT_SCHEMA_VERSION`) and the session id
    // is implicit from the endpoint, so duplicating them in `data`
    // would be noise. `kind` is encoded as the frame `type`.
    // 送出する `data` ペイロードから振り分け用フィールド（`v`、`sessionId`、`kind`）を取り除く。SSE フレームは
    // 既にエンベロープ階層で `v`（`EVENT_SCHEMA_VERSION`）を持ち、セッション ID はエンドポイントから自明なので、
    // `data` に重複させても雑音になるだけ。`kind` はフレームの `type` として表現される。
    const { v: _v, sessionId: _sid, kind: _kind, ...rest } = params;
    void _v;
    void _sid;
    void _kind;
    this.publishExtNotification(sessionId, type, rest);
  }

  // 【補足】フック（hooks）から通知されたアーティファクトを取り込む。復元中のセッションも受け付ける。
  // 現在のターンのメタデータを付けて upsertAndPublishArtifacts() に渡す。
  private async handleArtifactEvent(
    params: Record<string, unknown>,
  ): Promise<void> {
    const sessionId = params['sessionId'];
    const rawArtifacts = params['artifacts'];
    if (typeof sessionId !== 'string' || !Array.isArray(rawArtifacts)) {
      writeStderrLine(
        `[demux] session=${typeof sessionId === 'string' ? sessionId : '<missing>'} type=artifact_event action=dropped reason=malformed`,
      );
      return;
    }
    if (
      !this.ownsSession(sessionId) &&
      !this.inFlightRestoreIds.has(sessionId)
    ) {
      writeStderrLine(
        `[demux] session=${sessionId} type=artifact_event action=dropped reason=session_not_owned`,
      );
      return;
    }
    const entry = this.resolveEntry(sessionId);
    if (!entry) {
      writeStderrLine(
        `[demux] session=${sessionId} type=artifact_event action=dropped reason=session_not_found`,
      );
      return;
    }
    const hookEventName =
      typeof params['hookEventName'] === 'string'
        ? params['hookEventName']
        : undefined;
    const toolName =
      typeof params['toolName'] === 'string' ? params['toolName'] : undefined;
    const toolCallId =
      typeof params['toolCallId'] === 'string'
        ? params['toolCallId']
        : undefined;
    const artifacts = extractCappedArtifactInputs(
      rawArtifacts,
      entry.artifacts.inputBatchLimit(),
      entry.sessionId,
      'hook',
      (artifact) => ({
        ...artifactPayloadFields(artifact),
        source: 'hook' as const,
        hookEventName,
        toolName,
        toolCallId,
      }),
    );
    const turn = currentTurnMetadata(entry);
    await this.upsertAndPublishArtifacts(entry, artifacts, undefined, turn);
  }

  // 【補足】アーティファクトを登録し、変更を `artifact_changed` イベントとして発行する。
  // ワークスペースが未バインド、または準備（prepareArtifactWorkspace）に失敗した場合は保留キューに回し、
  // 後で drainDeferredSessionArtifacts() から再試行させる。
  private async upsertAndPublishArtifacts(
    entry: BridgeClientSessionEntry,
    artifacts: SessionArtifactInput[],
    options?: Parameters<SessionArtifactStore['upsertMany']>[1],
    turn: Pick<BridgeEvent, 'promptId' | 'originatorClientId'> = {},
  ): Promise<void> {
    if (!entry.artifactWorkspaceReady) {
      this.deferArtifactBatch(entry, artifacts, options, turn);
      writeStderrLine(
        `[artifacts] session=${entry.sessionId} action=deferred reason=workspace_not_bound`,
      );
      return;
    }
    try {
      await entry.prepareArtifactWorkspace?.();
    } catch {
      // A failing prepare rejects the whole update and would silently drop the
      // batch; park it in the deferred queue so a later drain retries it.
      // 準備の失敗は更新全体を拒否し、バッチを黙って捨ててしまう。保留キューに置いておき、後の drain で再試行させる。
      this.deferArtifactBatch(entry, artifacts, options, turn);
      writeStderrLine(
        `[artifacts] session=${entry.sessionId} action=deferred reason=workspace_prepare_failed`,
      );
      return;
    }
    await this.upsertAndPublishArtifactsReady(entry, artifacts, options, turn);
  }

  // 【補足】アーティファクトのバッチを保留キューに積む。保留中の合計件数が上限（inputBatchLimit）を
  // 超えたら、古いもの（先頭）から捨てる／切り詰める（メモリを無制限に使わないため）。
  private deferArtifactBatch(
    entry: BridgeClientSessionEntry,
    artifacts: SessionArtifactInput[],
    options: Parameters<SessionArtifactStore['upsertMany']>[1] | undefined,
    turn: Pick<BridgeEvent, 'promptId' | 'originatorClientId'>,
  ): void {
    if (artifacts.length === 0) return;
    entry.deferredArtifactBatches.push({ artifacts, options, turn });
    entry.deferredArtifactInputCount += artifacts.length;
    const limit = entry.artifacts.inputBatchLimit();
    let truncated = false;
    while (entry.deferredArtifactInputCount > limit) {
      const first = entry.deferredArtifactBatches[0];
      if (!first) break;
      const overflow = entry.deferredArtifactInputCount - limit;
      if (first.artifacts.length <= overflow) {
        entry.deferredArtifactBatches.shift();
        entry.deferredArtifactInputCount -= first.artifacts.length;
      } else {
        first.artifacts = first.artifacts.slice(overflow);
        entry.deferredArtifactInputCount -= overflow;
      }
      truncated = true;
    }
    if (truncated) {
      writeStderrLine(
        `[artifacts] session=${entry.sessionId} action=deferred_truncated reason=workspace_not_bound`,
      );
    }
  }

  // 【補足】ワークスペース準備済み前提でアーティファクトストアに一括登録（upsertMany）し、変更を発行する。
  // 例外は投げずにログを残して false を返す（呼び出し元が成否で再試行等を判断する）。
  private async upsertAndPublishArtifactsReady(
    entry: BridgeClientSessionEntry,
    artifacts: SessionArtifactInput[],
    options?: Parameters<SessionArtifactStore['upsertMany']>[1],
    turn: Pick<BridgeEvent, 'promptId' | 'originatorClientId'> = {},
  ): Promise<boolean> {
    try {
      const result = await entry.artifacts.upsertMany(artifacts, options);
      for (const warning of result.warnings ?? []) {
        writeStderrLine(
          `[artifacts] session=${entry.sessionId} action=warning reason=${JSON.stringify(
            warning,
          )}`,
        );
      }
      this.publishArtifactChanges(entry, result.changes, turn);
      return true;
    } catch (error) {
      writeStderrLine(
        `[artifacts] session=${entry.sessionId} action=dropped reason=${JSON.stringify(
          artifactIngestionErrorReason(error),
        )}`,
      );
      return false;
    }
  }

  private publishArtifactChanges(
    entry: BridgeClientSessionEntry,
    changes: SessionArtifactChange[],
    turn: Pick<BridgeEvent, 'promptId' | 'originatorClientId'>,
  ): void {
    for (const change of changes) {
      entry.events.publish({
        type: 'artifact_changed',
        data: { sessionId: entry.sessionId, change },
        ...turn,
      });
    }
  }

  // 【補足】拡張通知を EventBus へ発行する共通ヘルパー。turnScoped が true のときだけ promptId を付ける。
  // エントリが未登録なら早期イベントバッファへ積む。
  private publishExtNotification(
    sessionId: string,
    type: string,
    data: Record<string, unknown>,
    turnScoped = false,
  ): void {
    if (this.abandonedRestoreIds.has(sessionId)) {
      return;
    }
    const entry = this.resolveEntry(sessionId);
    const { promptId, ...originator } = currentTurnMetadata(entry);
    const frame: Omit<BridgeEvent, 'id' | 'v'> = {
      type,
      data,
      ...originator,
      ...(turnScoped && promptId ? { promptId } : {}),
    };
    if (entry) {
      entry.events.publish(frame);
      return;
    }
    // No entry yet — buffer for `drainEarlyEvents`. The bridge calls
    // `drainEarlyEvents` immediately after `byId.set(sessionId, entry)`
    // in `createSessionEntry`; if the session never registers (spawn
    // failure), the event is GC'd by TTL after EARLY_EVENT_TTL_MS.
    // エントリがまだ無い — `drainEarlyEvents` のためにバッファする。ブリッジは `createSessionEntry` 内で
    // `byId.set(sessionId, entry)` の直後に `drainEarlyEvents` を呼ぶ。セッションが登録されなかった場合
    // （起動失敗）、イベントは EARLY_EVENT_TTL_MS 経過後に TTL によって回収される。
    this.bufferEarlyEvent(sessionId, frame);
  }

  /**
   * Promote an in-session `current_model_update` extNotification to a
   * `model_switched` bus event. Suppressed while the bridge is driving
   * its own model roundtrip (`entry.modelRoundtripInFlight`) — there the
   * bridge publishes the authoritative `model_switched`, so promoting
   * here too would double-publish. A structured log records the decision
   * so the `dropped` case is observable.
   *
   * 日本語
   * セッション内の `current_model_update` 拡張通知を、バス上の `model_switched` イベントに昇格させる。
   * ブリッジ自身がモデル変更の往復を行っている間（`entry.modelRoundtripInFlight`）は抑止する。その場合は
   * ブリッジが正式な `model_switched` を発行するので、ここでも昇格させると二重発行になる。
   * `dropped` のケースも観測できるよう、判断結果を構造化ログに記録する。
   */
  private handleInSessionModelUpdate(params: Record<string, unknown>): void {
    const sessionId = params['sessionId'];
    const currentModelId = params['currentModelId'];
    if (typeof sessionId !== 'string' || typeof currentModelId !== 'string') {
      return;
    }
    const entry = this.resolveEntry(sessionId);
    if (!entry) {
      // No live session — a model switch only happens on an established
      // session, so unlike the MCP-budget path there is nothing to buffer.
      // ライブのセッションが無い — モデル切り替えは確立済みのセッションでしか起きないので、
      // MCP 予算の経路と違ってバッファすべきものは無い。
      writeStderrLine(
        `[demux] session=${sessionId} type=current_model_update action=dropped reason=no_entry`,
      );
      return;
    }
    if (entry.modelRoundtripInFlight) {
      // Bridge owns this change and will publish model_switched itself.
      // この変更はブリッジが所有しており、ブリッジ自身が model_switched を発行する。
      writeStderrLine(
        `[demux] session=${sessionId} type=current_model_update action=suppressed reason=bridge_roundtrip_in_flight`,
      );
      return;
    }
    if (this.onModelPromoted) {
      this.onModelPromoted(
        entry,
        currentModelId,
        entry.activePromptOriginatorClientId,
        params['subscriptionSignedOut'] === true,
      );
    } else {
      // `EventBus.publish` never throws (closed bus → undefined no-op); per
      // its documented contract we don't wrap it.
      // `EventBus.publish` は例外を投げない（閉じたバス → undefined を返すだけ）。文書化された契約に従い、
      // try/catch で包まない。
      entry.events.publish({
        type: 'model_switched',
        ...currentTurnMetadata(entry),
        data: {
          sessionId,
          modelId: currentModelId,
          ...(params['subscriptionSignedOut'] === true
            ? { subscriptionSignedOut: true }
            : {}),
        },
      });
    }
    writeStderrLine(
      `[demux] session=${sessionId} type=current_model_update action=promoted model=${currentModelId}`,
    );
  }

  /**
   * A2: promote an in-session `current_mode_update` extNotification to
   * `approval_mode_changed`. Uses the same suppression pattern as
   * `handleInSessionModelUpdate` — suppressed while the bridge is driving
   * its own approval-mode roundtrip (`entry.approvalModeRoundtripInFlight`)
   * — but diverges with two additions the model handler lacks: enum
   * validation against `KNOWN_APPROVAL_MODES`, and a legacy
   * `session_update{current_mode_update}` dual-emit for IDE companion
   * compat (transition — see §6 of the design doc), itself deduped via the
   * `legacyFrameSent` flag.
   *
   * 日本語
   * A2: セッション内の `current_mode_update` 拡張通知を `approval_mode_changed` に昇格させる。
   * `handleInSessionModelUpdate` と同じ抑止パターン（ブリッジ自身が承認モードの往復を行っている間
   * ＝`entry.approvalModeRoundtripInFlight` は抑止）を使うが、モデル用ハンドラには無い 2 つの追加がある:
   * `KNOWN_APPROVAL_MODES` による列挙値の検証と、IDE コンパニオン互換のための従来形式
   * `session_update{current_mode_update}` の二重発行（移行期間用。設計文書 §6 参照）。後者は
   * `legacyFrameSent` フラグで重複排除される。
   */
  private handleInSessionModeUpdate(params: Record<string, unknown>): void {
    const sessionId = params['sessionId'];
    const currentModeId = params['currentModeId'];
    if (typeof sessionId !== 'string' || typeof currentModeId !== 'string') {
      return;
    }
    // Validate against the known approval-mode enum before it fans out.
    // `Session.setMode` guards the symmetric send path with the same set
    // ("an unknown id would call setApprovalMode(undefined), leaving the
    // permission system undefined"); this is the receive path the agent
    // can reach without that validation, so an unknown id here would
    // propagate through `approval_mode_changed` to every SSE client and
    // land in the SDK reducer's `state.approvalMode`. Keep in lockstep
    // with `Session.setMode`'s `modeMap` keys (includes `auto`).
    // 配信する前に、既知の承認モードの列挙値で検証する。`Session.setMode` は対称の「送信」経路を同じ集合で
    // 守っている（「未知の ID は setApprovalMode(undefined) を呼び、権限システムを未定義状態にしてしまう」）。
    // ここはエージェントがその検証を経ずに到達できる「受信」経路なので、未知の ID は `approval_mode_changed`
    // を通じてすべての SSE クライアントに伝播し、SDK の reducer の `state.approvalMode` に入ってしまう。
    // `Session.setMode` の `modeMap` のキー（`auto` を含む）と歩調を合わせること。
    if (!KNOWN_APPROVAL_MODES.has(currentModeId)) {
      writeStderrLine(
        `[demux] session=${sessionId} type=current_mode_update action=dropped reason=unknown_mode mode=${currentModeId}`,
      );
      return;
    }
    // 【補足】Plan モードのときだけ、Plan 終了後に使う実行モード（planExecutionMode）を受け付ける。
    // 値は Plan 以外の既知モードに限る。
    const selected = params['planExecutionMode'];
    const planExecutionMode =
      currentModeId === 'plan' &&
      typeof selected === 'string' &&
      selected !== 'plan' &&
      KNOWN_APPROVAL_MODES.has(selected)
        ? selected
        : undefined;
    const entry = this.resolveEntry(sessionId);
    if (!entry) {
      writeStderrLine(
        `[demux] session=${sessionId} type=current_mode_update action=dropped reason=no_entry`,
      );
      return;
    }
    if (entry.approvalModeRoundtripInFlight) {
      writeStderrLine(
        `[demux] session=${sessionId} type=current_mode_update action=suppressed reason=bridge_roundtrip_in_flight`,
      );
      return;
    }
    if (this.onModePromoted) {
      this.onModePromoted(
        entry,
        currentModeId,
        entry.activePromptOriginatorClientId,
        planExecutionMode,
      );
    } else {
      // Fallback path (no `onModePromoted` injected — tests / non-bridge
      // consumers; production always wires the bridge callback). Mirror
      // the main path's full payload: the SDK's
      // `isApprovalModeChangedData` requires `previous` (non-empty
      // string) and `persisted` (boolean), so a `{ sessionId, next }`
      // shape fails validation and `asKnownDaemonEvent` drops the event.
      // `previous` is unavailable on this path (the cache lives on the
      // bridge's `SessionEntry`, not the demux interface), so seed it
      // with the protocol default.
      //
      // `EventBus.publish` never throws (a closed bus is a return-undefined
      // no-op and subscriber-enqueue failures are caught internally), so
      // per its documented contract we don't wrap it in try/catch.
      //
      // 日本語
      // フォールバック経路（`onModePromoted` が注入されていない — テストやブリッジ以外の利用者。本番では
      // 常にブリッジのコールバックが配線される）。メイン経路の完全なペイロードを再現する: SDK の
      // `isApprovalModeChangedData` は `previous`（空でない文字列）と `persisted`（boolean）を必須とするので、
      // `{ sessionId, next }` だけの形は検証に失敗し、`asKnownDaemonEvent` がイベントを捨ててしまう。
      // この経路では `previous` を得られない（キャッシュはブリッジの `SessionEntry` にあり、振り分け用
      // インターフェースには無い）ので、プロトコルの既定値で埋める。
      //
      // `EventBus.publish` は例外を投げない（閉じたバスは undefined を返すだけ、購読者へのキュー投入失敗も
      // 内部で捕捉される）ので、文書化された契約に従い try/catch で包まない。
      entry.events.publish({
        type: 'approval_mode_changed',
        ...currentTurnMetadata(entry),
        data: {
          sessionId,
          previous: 'default',
          next: currentModeId,
          persisted: false,
          ...(planExecutionMode ? { planExecutionMode } : {}),
        },
      });
    }
    // TODO(dual-emit-removal): also emit the legacy generic
    // `session_update{current_mode_update}` for one release cycle so the
    // VS Code IDE companion's existing `case 'current_mode_update'`
    // handler keeps working. Remove this block (and its tracking issue)
    // once the companion ships an `approval_mode_changed` handler.
    //
    // Skip it when the producer already sent the legacy frame itself: the
    // `exit_plan_mode` path (`Session.sendCurrentModeUpdateNotification`)
    // calls `sendUpdate` before this extNotification, which
    // `BridgeClient.sessionUpdate` already fanned onto the bus as the same
    // `session_update{current_mode_update}` frame. Dual-emitting here would
    // deliver it twice. The `setMode` path omits the flag (it has no
    // `sendUpdate`), so its dual-emit still fires.
    //
    // Use the canonical ACP-nested shape (`data.update.sessionUpdate`),
    // matching what `BridgeClient.sessionUpdate` publishes for a real
    // `current_mode_update` notification. A flat
    // `{ sessionId, sessionUpdate, currentModeId }` would (a) not be
    // recognised by the companion's standard `data.update.sessionUpdate`
    // switch, and (b) collide structurally with the real `session_update`
    // the agent already emits on the `exit_plan_mode` path — leaving two
    // incompatible shapes on the bus for one change.
    //
    // 日本語
    // TODO(dual-emit-removal): 1 リリースサイクルの間、従来の汎用 `session_update{current_mode_update}` も
    // 発行し、VS Code IDE コンパニオンの既存の `case 'current_mode_update'` ハンドラが動き続けるようにする。
    // コンパニオンが `approval_mode_changed` ハンドラを出荷したら、このブロック（と追跡 issue）を削除すること。
    //
    // 発行元が既に従来フレームを自分で送っている場合はスキップする: `exit_plan_mode` の経路
    // （`Session.sendCurrentModeUpdateNotification`）は、この拡張通知の前に `sendUpdate` を呼んでおり、
    // それを `BridgeClient.sessionUpdate` が同じ `session_update{current_mode_update}` フレームとして既に
    // バスへ流している。ここで二重発行すると 2 回届いてしまう。`setMode` の経路はこのフラグを付けない
    // （`sendUpdate` が無い）ので、二重発行は引き続き行われる。
    //
    // 正規の ACP の入れ子形式（`data.update.sessionUpdate`）を使い、本物の `current_mode_update` 通知に対して
    // `BridgeClient.sessionUpdate` が発行するものと一致させる。平坦な `{ sessionId, sessionUpdate, currentModeId }`
    // だと、(a) コンパニオンの標準の `data.update.sessionUpdate` による switch で認識されず、(b) `exit_plan_mode`
    // 経路でエージェントが既に発行している本物の `session_update` と構造的に衝突し、1 つの変更に対して
    // 互換性の無い 2 つの形がバス上に残ってしまう。
    if (params['legacyFrameSent'] === true) {
      writeStderrLine(
        `[demux] session=${sessionId} type=current_mode_update action=promoted mode=${currentModeId} legacy_frame=skipped`,
      );
      return;
    }
    // `EventBus.publish` never throws (closed bus → undefined no-op); per its
    // documented contract we don't wrap it in try/catch.
    // `EventBus.publish` は例外を投げない（閉じたバス → undefined を返すだけ）。文書化された契約に従い
    // try/catch で包まない。
    entry.events.publish({
      type: 'session_update',
      ...currentTurnMetadata(entry),
      data: {
        sessionId,
        update: {
          sessionUpdate: 'current_mode_update',
          currentModeId,
        },
      },
    });
    writeStderrLine(
      `[demux] session=${sessionId} type=current_mode_update action=promoted mode=${currentModeId}`,
    );
  }

  /**
   * Enqueue `frame` for `sessionId`. Lazy TTL sweep runs first so
   * caller doesn't pay for stale entries before deciding whether
   * the session-cap is reached. New sessionIds past
   * `MAX_EARLY_EVENT_SESSIONS` are dropped (defense against a
   * malicious / buggy child fanning out fake sessionIds); same-
   * sessionId frames past `MAX_EARLY_EVENTS_PER_SESSION` are
   * dropped to bound per-session memory.
   *
   * 日本語
   * `sessionId` 宛ての `frame` をキューに積む。呼び出し側が古いエントリの分まで負担してからセッション上限に
   * 達したかを判断することのないよう、先に遅延 TTL 掃除を行う。`MAX_EARLY_EVENT_SESSIONS` を超える新しい
   * sessionId は捨てる（悪意ある／バグのある子が偽の sessionId を大量に作ることへの防御）。同じ sessionId の
   * フレームが `MAX_EARLY_EVENTS_PER_SESSION` を超えた分も、セッションあたりのメモリを抑えるため捨てる。
   */
  private bufferEarlyEvent(
    sessionId: string,
    frame: Omit<BridgeEvent, 'id' | 'v'>,
  ): void {
    if (this.abandonedRestoreIds.has(sessionId)) {
      return;
    }
    const now = Date.now();
    // Drop frames for ids the bridge has already marked closed/killed.
    // Sweep + check before any other work so a malicious / buggy child
    // can't keep appending post-mortem frames against an old id. Live
    // ids that re-register (load/resume or a caller-supplied-id spawn) clear
    // their tombstone in `drainEarlyEvents`.
    //
    // Skip the tombstone check for ids currently being registered so a
    // legitimate owner can receive its ACP-call-time extended notifications.
    //
    // 日本語
    // ブリッジが既に終了／強制終了済みとした ID 宛てのフレームは捨てる。悪意ある／バグのある子が古い ID に
    // 対して死後のフレームを追記し続けられないよう、他の処理より先に掃除とチェックを行う。再登録される
    // ライブの ID（load/resume や呼び出し元指定 ID での起動）は `drainEarlyEvents` で墓標が消される。
    //
    // 正当な所有者が ACP 呼び出し時点の拡張通知を受け取れるよう、現在登録中の ID については墓標チェックを省く。
    this.sweepExpiredTombstones(now);
    if (
      this.tombstonedSessionIds.has(sessionId) &&
      !this.inFlightSessionRegistrationIds.has(sessionId)
    ) {
      writeStderrLine(
        `qwen serve: dropping early extNotification ` +
          `for tombstoned session ${JSON.stringify(sessionId)} ` +
          `(post-close stale event)`,
      );
      return;
    }
    this.sweepExpiredEarlyEvents(now);
    let buf = this.earlyEvents.get(sessionId);
    if (!buf) {
      if (this.earlyEvents.size >= MAX_EARLY_EVENT_SESSIONS) {
        // Hitting this cap means the daemon is under notification
        // pressure from 64+ concurrent sessions — worth surfacing.
        // この上限に達するのは、デーモンが 64 以上の同時セッションから通知の圧力を受けているということで、
        // 表に出す価値がある。
        writeStderrLine(
          `qwen serve: dropping early extNotification — ` +
            `early-event buffer at MAX_EARLY_EVENT_SESSIONS ` +
            `(${MAX_EARLY_EVENT_SESSIONS}); possible session-id fanout abuse`,
        );
        return;
      }
      buf = { frames: [], expiresAt: now + EARLY_EVENT_TTL_MS };
      this.earlyEvents.set(sessionId, buf);
    }
    if (buf.frames.length >= MAX_EARLY_EVENTS_PER_SESSION) {
      writeStderrLine(
        `qwen serve: dropping early extNotification ` +
          `for session ${JSON.stringify(sessionId)} — per-session ` +
          `cap (${MAX_EARLY_EVENTS_PER_SESSION}) reached`,
      );
      return;
    }
    buf.frames.push(frame);
  }

  // 【補足】期限切れの早期イベント／墓標を削除する遅延掃除（タイマーを使わず、アクセス時にまとめて行う）。
  // Map を for...of で走査しながら delete しても、JS の Map では安全に動作する（Java の ConcurrentModificationException は起きない）。
  private sweepExpiredEarlyEvents(now: number): void {
    for (const [sid, buf] of this.earlyEvents) {
      if (buf.expiresAt <= now) this.earlyEvents.delete(sid);
    }
  }

  private sweepExpiredTombstones(now: number): void {
    for (const [sid, expiresAt] of this.tombstonedSessionIds) {
      if (expiresAt <= now) this.tombstonedSessionIds.delete(sid);
    }
  }

  /**
   * Mark a sessionId as closed so a late `extNotification` from the
   * dying child can't leak into the early-event buffer. Bridge factory
   * calls this from every `byId.delete(sid)` site (kill path,
   * channel.exited handler, closeSession). Idempotent on already-
   * tombstoned ids — refreshes the TTL so a recently-killed id stays
   * dead long enough for any in-flight stale frames to expire.
   *
   * 日本語
   * sessionId を「終了済み」として印を付け、終了しかけの子から遅れて届いた `extNotification` が早期イベント
   * バッファに漏れ込めないようにする。ブリッジファクトリは `byId.delete(sid)` を行うすべての箇所（kill 経路、
   * channel.exited ハンドラ、closeSession）からこれを呼ぶ。既に墓標がある ID に対しては冪等で、TTL を更新する。
   * これにより最近 kill された ID は、処理中の古いフレームがすべて期限切れになるまで十分長く「死んだ」ままになる。
   */
  markSessionClosed(sessionId: string): void {
    const now = Date.now();
    // Bound `tombstonedSessionIds` under session churn. On a daemon
    // that closes/kills many sessions but rarely receives
    // extNotifications, the map would grow monotonically without this
    // sweep. O(map size) but cheap (one integer compare per entry);
    // under any realistic workload the map stays small.
    // セッションの入れ替わりが激しくても `tombstonedSessionIds` を有界に保つ。多数のセッションを終了／kill
    // するが拡張通知はめったに受け取らないデーモンでは、この掃除が無いと Map が単調に増え続ける。
    // Map のサイズに比例するが安価（エントリごとに整数比較 1 回）で、現実的な負荷では Map は小さいままである。
    this.sweepExpiredTombstones(now);
    this.tombstonedSessionIds.set(sessionId, now + EARLY_EVENT_TTL_MS);
    // Purge any frames already buffered for this id — they're now
    // stale by definition (their session is dead).
    // この ID 用に既にバッファされたフレームを消去する — セッションが死んだので、定義上もう古い。
    this.earlyEvents.delete(sessionId);
  }

  /**
   * Mark a sessionId as currently being restored via `session/load` /
   * `session/resume`. While in this set, `bufferEarlyEvent` accepts
   * frames for the id even if it's tombstoned — so restore-time
   * early events from the freshly-restored child reach
   * `drainEarlyEvents` instead of being rejected by the tombstone.
   *
   * Bridge factory calls this BEFORE awaiting the ACP restore call.
   * `clearRestoreInFlight` is paired in the matching `finally` so a
   * failed restore doesn't leave a dangling allow-list entry.
   *
   * 日本語
   * sessionId を `session/load` / `session/resume` による復元中として印を付ける。この集合に入っている間は、
   * 墓標があっても `bufferEarlyEvent` がその ID のフレームを受け付けるので、復元したばかりの子からの
   * 復元時の早期イベントが墓標に拒否されずに `drainEarlyEvents` まで届く。
   *
   * ブリッジファクトリは ACP の復元呼び出しを await する「前に」これを呼ぶ。対応する `finally` で
   * `clearRestoreInFlight` を呼ぶので、復元が失敗しても許可リストにエントリが残りっぱなしにならない。
   */
  markRestoreInFlight(sessionId: string): void {
    this.markSessionRegistrationInFlight(sessionId);
    this.inFlightRestoreIds.add(sessionId);
  }

  /**
   * Transfer an id from closed/abandoned ownership to a new registration
   * attempt before its ACP call starts. The in-flight allow-list is what lets
   * legitimate early notifications bypass the ordinary close tombstone until
   * `createSessionEntry` can drain them.
   *
   * 日本語
   * ACP 呼び出しを始める前に、ID を「終了済み／放棄済み」の所有から新しい登録の試みへ移す。
   * 処理中の許可リストがあるからこそ、`createSessionEntry` が取り出せるようになるまで、正当な早期通知が
   * 通常の close 墓標を迂回できる。
   */
  markSessionRegistrationInFlight(sessionId: string): void {
    this.clearAbandonedRestoreFence(sessionId);
    this.inFlightSessionRegistrationIds.add(sessionId);
  }

  /**
   * Drop the abandoned-restore fence for `sessionId`.
   *
   * The fence has no TTL and suppresses session updates, guardrail events,
   * and child notifications, so it must not outlive the abandoned attempt it
   * was raised for. The bridge clears it whenever a legitimate owner takes
   * the id — a new restore, or `createSessionEntry` registering a session
   * from any other route.
   *
   * 日本語
   * `sessionId` に対する「放棄された復元」のフェンスを外す。
   *
   * このフェンスには TTL が無く、セッション更新・ガードレールイベント・子からの通知を抑止するので、
   * フェンスを立てる原因になった放棄された試みより長く残してはならない。ブリッジは正当な所有者が
   * その ID を取るとき（新しい復元、または他の経路から `createSessionEntry` がセッションを登録するとき）に
   * 必ずこれを外す。
   */
  clearAbandonedRestoreFence(sessionId: string): void {
    this.abandonedRestoreIds.delete(sessionId);
  }

  /**
   * Companion to `markRestoreInFlight`. Bridge factory calls this when
   * the restore IIFE settles — after `createSessionEntry` runs
   * (success) or after the ACP restore call fails (error). Cleared to
   * prevent the Set from growing forever under high restore churn.
   *
   * 日本語
   * `markRestoreInFlight` の対になる処理。ブリッジファクトリは、復元用の即時実行関数（IIFE）が決着したとき
   * （成功時は `createSessionEntry` の実行後、失敗時は ACP の復元呼び出しが失敗した後）にこれを呼ぶ。
   * 復元が頻繁に繰り返されても Set が永遠に増え続けないよう、ここで消す。
   */
  clearRestoreInFlight(sessionId: string): void {
    this.inFlightRestoreIds.delete(sessionId);
    this.clearSessionRegistrationInFlight(sessionId);
  }

  // 【補足】登録中の許可リストから ID を外す（復元以外の、呼び出し元指定 ID での起動が決着したとき用）。
  clearSessionRegistrationInFlight(sessionId: string): void {
    this.inFlightSessionRegistrationIds.delete(sessionId);
  }

  // 【補足】復元の呼び出し元がタイムアウトで諦めたときに呼ばれる。処理中リストから外し、
  // 放棄フェンス（abandonedRestoreIds）を立て、バッファ済みの早期イベントも捨てる。
  // 以後、キャンセルできない ACP 要求が遅れて生んだ通知はすべて無視される。
  markRestoreAbandoned(sessionId: string): void {
    this.inFlightRestoreIds.delete(sessionId);
    this.inFlightSessionRegistrationIds.delete(sessionId);
    this.abandonedRestoreIds.add(sessionId);
    this.earlyEvents.delete(sessionId);
  }

  /**
   * Drain any frames buffered for `sessionId` onto `entry.events`.
   * Bridge calls this immediately after `byId.set(sessionId, entry)`
   * in `createSessionEntry`. The frames were captured before the
   * entry existed (e.g. MCP discovery during the child's `newSession`
   * handler), so draining them now lands them in the replay ring as
   * the FIRST events of this session.
   *
   * Public so the bridge factory can call it directly. Idempotent on
   * unknown sessionIds.
   *
   * 日本語
   * `sessionId` 用にバッファされたフレームを `entry.events` へ流し出す。ブリッジは `createSessionEntry` 内で
   * `byId.set(sessionId, entry)` の直後にこれを呼ぶ。これらのフレームはエントリが存在する前に捕捉されたもの
   * （例: 子の `newSession` ハンドラ中の MCP 探索）なので、今流し出すと、このセッションの「最初の」イベントとして
   * リプレイ用リングに入る。
   *
   * ブリッジファクトリから直接呼べるよう public にしている。未知の sessionId に対しては冪等（何もしない）。
   */
  drainEarlyEvents(sessionId: string, entry: BridgeClientSessionEntry): void {
    // A fresh registration clears any tombstone for this id — this is
    // the legitimate "load/resume of a persisted session id" case.
    // Any stale pre-tombstone frame was already rejected by
    // `bufferEarlyEvent`; clearing the tombstone now means subsequent
    // notifications flow through the normal `entry.events.publish`
    // path.
    // 新しい登録は、この ID の墓標をすべて消す — これは「永続化されたセッション ID の load/resume」という
    // 正当なケース。墓標が付く前の古いフレームは既に `bufferEarlyEvent` で拒否されているので、ここで墓標を
    // 消せば、以後の通知は通常の `entry.events.publish` 経路を流れる。
    this.tombstonedSessionIds.delete(sessionId);
    const buf = this.earlyEvents.get(sessionId);
    if (!buf) return;
    for (const frame of buf.frames) {
      if (frame.type === 'session_recording_degraded') {
        entry.recordingDegraded = true;
      }
      entry.events.publish(frame);
    }
    this.earlyEvents.delete(sessionId);
  }

  // 【補足】ACP `fs/write_text_file` の受け口。エージェントがファイルを書き込むときに呼ばれる。
  // 注入された BridgeFileSystem があればそれに委譲し、無ければ以下のインライン実装で
  // 「シンボリックリンク解決 → 既存の権限ビット取得 → 一時ファイルへ排他作成で書き込み → chmod/chown →
  //  rename で原子的に置き換え」を行う。失敗時は一時ファイルを削除して元のエラーを投げる。
  async writeTextFile(
    params: WriteTextFileRequest,
  ): Promise<WriteTextFileResponse> {
    // Delegate to the injected `BridgeFileSystem` when present.
    // Production `qwen serve` wires `WorkspaceFileSystem` through a
    // serve-side adapter so writes get the trust-gate + TOCTOU +
    // symlink + `.gitignore` + audit machinery the inline proxy below
    // lacks. Tests, Mode A consumers, channels, and IDE companion
    // fall through to the inline path.
    // 注入された `BridgeFileSystem` があればそれに委譲する。本番の `qwen serve` は serve 側アダプタを通じて
    // `WorkspaceFileSystem` を配線するので、書き込みには下のインライン代理実装に無い信頼ゲート・TOCTOU 対策・
    // シンボリックリンク対策・`.gitignore`・監査の仕組みが適用される。テスト、Mode A の利用者、チャネル、
    // IDE コンパニオンはインライン経路に進む。
    if (this.fileSystem) {
      // Preserve FsError structure over ACP wire. Without this catch,
      // an `FsError({kind:'untrusted_workspace'})` from the adapter
      // would land at the agent with the kind/status/hint stripped.
      // See `preserveFsErrorOverAcp` for rationale.
      // ACP のワイヤ上で FsError の構造を保つ。この catch が無いと、アダプタからの
      // `FsError({kind:'untrusted_workspace'})` は kind/status/hint が剥がされた状態でエージェントに届く。
      // 理由は `preserveFsErrorOverAcp` を参照。
      try {
        return await this.fileSystem.writeText(params);
      } catch (err) {
        preserveFsErrorOverAcp(err);
      }
    }
    // Stage 1 known divergence: this raw `fs.writeFile` reimplements file
    // I/O instead of delegating to core's filesystem service. The
    // user-visible scenarios where they differ:
    //   - BOM handling: this drops/re-encodes whatever the agent passed;
    //     core would preserve.
    //   - Non-UTF-8 source files: round-tripping through utf8 mangles
    //     content.
    //   - Original line endings: core preserves CRLF on Windows files;
    //     this writes whatever the agent buffered.
    // Wiring core's FileSystemService through the bridge requires
    // exposing it as a constructor dep; the cost-benefit is low for
    // Stage 1 (most agent-side tools call core directly, NOT through
    // these ACP fs methods) and Stage 2 in-process eliminates the
    // bridge fs proxy entirely. Tracked as a Stage 2 prerequisite —
    // the `BridgeFileSystem` injection addresses exactly this seam.
    //
    // BSA0D: write-then-rename so a SIGKILL / OOM mid-write doesn't
    // leave the target truncated. POSIX `rename` is atomic within the
    // same filesystem; on Windows it's atomic when the target doesn't
    // exist (we tolerate the race-on-overwrite case as a Stage 2
    // gap). The tmp file lives in the same directory so the rename
    // can't cross filesystem boundaries (which would degrade to a
    // copy + race re-emerges).
    //
    // BX8Yw: rename would replace a symlink at the target path with a
    // regular file, leaving the original symlink target unchanged
    // while the write appears successful. Resolve symlinks via
    // `realpath` first so the atomic write lands at the actual file.
    //
    // BfFvO: dangling-symlink case — `realpath` throws ENOENT when
    // the symlink's target doesn't exist. A blanket catch then
    // silently falls back to `params.path` (the symlink itself), and
    // `rename(tmp, params.path)` would replace the symlink with a
    // regular file — exactly the bug BX8Yw was supposed to fix.
    // Distinguish "path doesn't exist at all" (truly new file →
    // write through) from "dangling symlink" (symlink exists, target
    // doesn't → write through to the symlink's intended target so
    // the symlink stays a symlink and points at a fresh file).
    //
    // 日本語
    // Stage 1 の既知の相違: この生の `fs.writeFile` は core のファイルシステムサービスに委譲せず、ファイル I/O を
    // 独自に再実装している。ユーザーから見て違いが出るケース:
    //   - BOM の扱い: ここではエージェントが渡したものを落とす／再エンコードする。core なら保持する。
    //   - UTF-8 以外のソースファイル: utf8 を経由した往復で内容が壊れる。
    //   - 元の改行コード: core は Windows ファイルの CRLF を保持するが、ここではエージェントがバッファしたまま書く。
    // core の FileSystemService をブリッジ経由で配線するにはコンストラクタ依存として公開する必要があるが、
    // Stage 1 では費用対効果が低い（エージェント側のほとんどのツールはこれらの ACP fs メソッドを通さず core を
    // 直接呼ぶ）し、Stage 2 のインプロセス化でブリッジの fs 代理は完全に無くなる。Stage 2 の前提条件として
    // 追跡されており、`BridgeFileSystem` の注入はまさにこの継ぎ目に対処するもの。
    //
    // BSA0D: 書き込んでから rename する方式にし、書き込み途中の SIGKILL / OOM で対象が切り詰められた状態で
    // 残らないようにする。POSIX の `rename` は同一ファイルシステム内では原子的。Windows では対象が存在しない
    // 場合に原子的（上書き時の競合は Stage 2 の課題として許容している）。一時ファイルは同じディレクトリに置くので、
    // rename がファイルシステムの境界をまたぐことはない（またぐとコピーに格下げされ、競合が再発する）。
    //
    // BX8Yw: rename は対象パスにあるシンボリックリンクを通常ファイルで置き換えてしまい、元のリンク先は
    // 変わらないのに書き込みは成功したように見える。そこで先に `realpath` でシンボリックリンクを解決し、
    // 原子的な書き込みが実際のファイルに対して行われるようにする。
    //
    // BfFvO: リンク切れ（dangling）シンボリックリンクのケース — リンク先が存在しないと `realpath` は ENOENT を
    // 投げる。一律に catch すると黙って `params.path`（シンボリックリンク自身）にフォールバックし、
    // `rename(tmp, params.path)` がシンボリックリンクを通常ファイルで置き換えてしまう — まさに BX8Yw が
    // 直すはずだったバグ。「パスがそもそも存在しない」（本当に新規ファイル → そのまま書く）と
    // 「リンク切れシンボリックリンク」（リンクはあるがリンク先が無い → リンクが意図した先に書き、リンクは
    // リンクのまま新しいファイルを指すようにする）を区別する。
    let realTarget = params.path;
    try {
      realTarget = await fs.realpath(params.path);
    } catch (err) {
      const code =
        err && typeof err === 'object' && 'code' in err
          ? (err as { code?: unknown }).code
          : undefined;
      if (code !== 'ENOENT') throw err;
      // realpath ENOENT can mean (a) path doesn't exist at all, or
      // (b) the path is a symlink whose target doesn't exist. Use
      // `readlink` to disambiguate. If it succeeds we've got a
      // dangling symlink → resolve its target manually so the
      // subsequent rename creates the target instead of replacing
      // the symlink.
      // realpath の ENOENT は、(a) パスがそもそも存在しない、または (b) パスがシンボリックリンクでリンク先が
      // 存在しない、のどちらかを意味する。`readlink` で判別する。成功すればリンク切れシンボリックリンクなので、
      // リンク先を手動で解決し、後続の rename がシンボリックリンクを置き換えるのではなくリンク先を作るようにする。
      try {
        const linkTarget = await fs.readlink(params.path);
        realTarget = path.resolve(path.dirname(params.path), linkTarget);
      } catch {
        // readlink also failed → truly non-existent path → write
        // through to the original (it'll be created).
        // readlink も失敗 → 本当に存在しないパス → 元のパスにそのまま書く（新規作成される）。
      }
    }
    // BX8Yp + BX9_h: temp filename must include random bytes —
    // PID+ms alone collides under `sessionScope: 'thread'` (two
    // concurrent sessions writing the same path in the same ms) AND
    // can collide between concurrent prompts in one session. Add a
    // UUID and create exclusively (`flag: 'wx'`) so any residual
    // collision fails before content is overwritten.
    // BX8Yp + BX9_h: 一時ファイル名にはランダムな値を含める必要がある — PID とミリ秒だけでは
    // `sessionScope: 'thread'` の下で衝突する（2 つの同時セッションが同じミリ秒に同じパスへ書く）し、
    // 1 セッション内の同時プロンプト間でも衝突し得る。UUID を加え、排他的に作成（`flag: 'wx'`）することで、
    // それでも残る衝突は内容が上書きされる前に失敗させる。
    const tmp = `${realTarget}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`;
    // BkwQW: preserve the existing target's mode bits (and owner/group
    // where possible) so editing a `0600` secret doesn't downgrade
    // it to `0644` via the process umask, and an executable file
    // doesn't lose its `+x` bit. Snapshot before write — if the
    // target doesn't exist yet, `preserveMode` stays undefined and
    // the new file gets the `0o600` default applied at the
    // `fs.writeFile` call below (NOT umask defaults — the explicit
    // `mode` argument bypasses umask for atomicity, see the `Blehd`
    // comment on `writeFile` for why).
    // BkwQW: 既存の対象ファイルのモードビット（可能なら所有者／グループも）を保持し、`0600` の秘密ファイルを
    // 編集してもプロセスの umask で `0644` に格下げされたり、実行ファイルが `+x` ビットを失ったりしないようにする。
    // 書き込み前にスナップショットを取る — 対象がまだ存在しなければ `preserveMode` は undefined のままで、新規
    // ファイルには下の `fs.writeFile` 呼び出しで既定の `0o600` が適用される（umask の既定ではない — 明示的な
    // `mode` 引数は原子性のために umask を回避する。理由は `writeFile` の `Blehd` コメントを参照）。
    // 【補足】`& 0o7777` は種別ビットを除いた権限ビット（setuid/setgid/sticky＋rwx）だけを取り出すマスク。
    let preserveMode: { mode: number; uid: number; gid: number } | undefined;
    try {
      const targetStat = await fs.stat(realTarget);
      preserveMode = {
        mode: targetStat.mode & 0o7777,
        uid: targetStat.uid,
        gid: targetStat.gid,
      };
    } catch (err) {
      const code =
        err && typeof err === 'object' && 'code' in err
          ? (err as { code?: unknown }).code
          : undefined;
      if (code !== 'ENOENT') throw err;
      // New file — leave `preserveMode` undefined; the writeFile call
      // below substitutes the `0o600` default via `?? 0o600`.
      // 新規ファイル — `preserveMode` は undefined のままにする。下の writeFile 呼び出しが `?? 0o600` で
      // 既定値 `0o600` を代わりに使う。
    }
    try {
      // Blehd: pass `mode` to `writeFile` so the temp file is
      // CREATED with the preserved mode (atomically, via the
      // syscall's open(O_CREAT, mode)). The previous "create with
      // umask defaults → chmod after" had a window where a `0600`
      // secret-edit existed at `0644` on disk before chmod ran,
      // briefly readable by anyone with directory access. Passing
      // `mode` shrinks that window to "doesn't exist". On Windows
      // the mode bits are mostly ignored by the OS; that's fine
      // since the platform has no equivalent threat model here.
      // Blehd: `writeFile` に `mode` を渡し、一時ファイルを保持したいモードで「作成」する（システムコールの
      // open(O_CREAT, mode) により原子的に）。以前の「umask 既定で作成 → 後から chmod」方式では、chmod が走る前に
      // `0600` の秘密ファイルの編集内容が `0644` でディスク上に存在する時間帯があり、ディレクトリにアクセスできる
      // 誰もが一瞬読めてしまった。`mode` を渡すことでその時間帯は「存在しない」まで縮まる。Windows では
      // モードビットはほぼ OS に無視されるが、同等の脅威モデルが無いので問題ない。
      await fs.writeFile(tmp, params.content, {
        encoding: 'utf8',
        flag: 'wx',
        mode: preserveMode?.mode ?? 0o600,
      });
      if (preserveMode) {
        // `writeFile`'s `mode` option is `mode & ~umask` on POSIX,
        // so a tight umask (e.g. operator's shell `umask 077` for
        // 0o600 default) could still drop bits we wanted preserved.
        // Belt-and-suspenders chmod brings the file to EXACTLY the
        // target's preserved mode regardless of umask interference.
        // `writeFile` の `mode` オプションは POSIX では `mode & ~umask` になるので、厳しい umask（例: 0o600 を
        // 既定にするための運用者シェルの `umask 077`）では保持したいビットが落ちる可能性がある。念のための
        // chmod（belt-and-suspenders）で、umask の干渉に関係なく対象の保持モードに「正確に」合わせる。
        await fs.chmod(tmp, preserveMode.mode).catch(() => {
          /* chmod failed (Windows / fs without permission bits) */
          // chmod 失敗（Windows や権限ビットを持たないファイルシステム）。無視する。
        });
        // chown is owner-restricted on POSIX; non-root daemons hit
        // EPERM here. Silent ignore — preserving mode is the
        // first-order goal, ownership is a stretch goal.
        // chown は POSIX では所有者に制限されており、root でないデーモンではここで EPERM になる。黙って無視する —
        // モードの保持が第一の目標で、所有者の保持はできればよい程度の目標。
        await fs.chown(tmp, preserveMode.uid, preserveMode.gid).catch(() => {
          /* expected EPERM for non-root operators */
          // root でない運用者では EPERM が想定どおり発生する。
        });
      }
      await fs.rename(tmp, realTarget);
    } catch (err) {
      // Best-effort cleanup if the write succeeded but rename failed
      // (e.g. permission change between calls). Swallow cleanup
      // errors — the original failure is the meaningful one.
      // 書き込みは成功したが rename が失敗した場合（例: 呼び出しの合間に権限が変わった）のベストエフォートな後始末。
      // 後始末のエラーは握りつぶす — 意味があるのは元の失敗の方。
      await fs.unlink(tmp).catch(() => {});
      throw err;
    }
    return {};
  }

  // 【補足】ACP `fs/read_text_file` の受け口。エージェントがファイルを読むときに呼ばれる。
  // 注入された BridgeFileSystem があれば委譲。無ければ limit/line を検証し、通常ファイルかつ 100 MiB 以下で
  // あることを確認してから読み込み、line（1 始まり）/ limit で指定された行範囲だけを返す。
  async readTextFile(
    params: ReadTextFileRequest,
  ): Promise<ReadTextFileResponse> {
    // Delegate to the injected `BridgeFileSystem` when present
    // (parallels the write path above). Production `qwen serve` wires
    // `WorkspaceFileSystem` adapter; tests + Mode A + channels + IDE
    // companion fall through to the inline proxy below.
    // 注入された `BridgeFileSystem` があれば委譲する（上の書き込み経路と同様）。本番の `qwen serve` は
    // `WorkspaceFileSystem` アダプタを配線する。テスト、Mode A、チャネル、IDE コンパニオンは下のインライン代理実装に進む。
    if (this.fileSystem) {
      // Preserve FsError structure over ACP wire.
      // See sibling block in `writeTextFile` for rationale.
      // ACP のワイヤ上で FsError の構造を保つ。理由は `writeTextFile` の同様のブロックを参照。
      try {
        return await this.fileSystem.readText(params);
      } catch (err) {
        preserveFsErrorOverAcp(err);
      }
    }
    // Reject obviously-degenerate `limit` up front. Without this,
    // `sliceLineRange` hits the `end < start` path and returns an
    // unexpectedly-larger slice (or empty depending on internals).
    // ACP doesn't define semantics for limit ≤ 0, so treat as "no
    // bytes wanted".
    // 明らかに退化した `limit` は最初に弾く。これが無いと `sliceLineRange` が `end < start` の経路に入り、
    // 予想外に大きな切り出し（内部実装次第では空）を返してしまう。ACP は limit ≤ 0 の意味論を定めていないので、
    // 「1 バイトも要らない」と扱う。
    if (typeof params.limit === 'number' && params.limit <= 0) {
      return { content: '' };
    }
    if (
      typeof params.limit === 'number' &&
      params.limit > 0 &&
      !Number.isSafeInteger(params.limit)
    ) {
      throw RequestError.invalidParams(
        undefined,
        `\`limit\` must be a positive integer, got ${params.limit}`,
      );
    }
    if (
      typeof params.line === 'number' &&
      params.line > 0 &&
      !Number.isSafeInteger(params.line)
    ) {
      throw RequestError.invalidParams(
        undefined,
        `\`line\` must be a positive integer, got ${params.line}`,
      );
    }
    // BSA0E: cap the file size we'll buffer into RSS at 100 MiB so a
    // request like `{ line: 1, limit: 10 }` against a 500 MB log
    // doesn't cost the daemon 500 MB of memory just to return 10
    // lines. Stage 2's in-process refactor will replace this proxy
    // with a streaming readline implementation that stops at the
    // requested range; until then the cap is the cheapest defense.
    //
    // BX8YO: also reject non-regular files. Character devices, named
    // pipes (FIFOs), procfs / sysfs entries, sockets etc. can report
    // `stats.size === 0` while producing unbounded data on read, so
    // a size-only cap doesn't protect against `/dev/zero` /
    // `/dev/urandom` / `/proc/kcore`-style inputs. ACP's contract
    // for `readTextFile` is "regular file"; everything else is an
    // operator-supplied path mistake or an adversarial-prompt
    // attempt and should fail loud.
    //
    // 日本語
    // BSA0E: RSS（常駐メモリ）にバッファするファイルサイズを 100 MiB に制限し、500 MB のログに対する
    // `{ line: 1, limit: 10 }` のような要求で、10 行を返すためだけにデーモンが 500 MB のメモリを使わないようにする。
    // Stage 2 のインプロセス化のリファクタリングで、この代理実装は要求範囲で止まるストリーミングの readline 実装に
    // 置き換わる予定。それまではこの上限が最も安価な防御。
    //
    // BX8YO: 通常ファイル以外も拒否する。キャラクタデバイス、名前付きパイプ（FIFO）、procfs / sysfs のエントリ、
    // ソケット等は `stats.size === 0` を報告しながら読み込み時に無制限のデータを生成し得るので、サイズだけの
    // 上限では `/dev/zero` / `/dev/urandom` / `/proc/kcore` のような入力を防げない。ACP の `readTextFile` の
    // 契約は「通常ファイル」であり、それ以外は運用者が指定したパスの誤りか、敵対的なプロンプトによる試みなので、
    // はっきり失敗させるべき。
    const READ_FILE_SIZE_CAP = 100 * 1024 * 1024;
    const stats = await fs.stat(params.path);
    if (!stats.isFile()) {
      throw new Error(
        `readTextFile: ${params.path} is not a regular file ` +
          `(reported as ${describeStatKind(stats)}). ` +
          `Pipe / device / proc-like inputs can produce unbounded data ` +
          `and aren't supported by the bridge fs proxy.`,
      );
    }
    if (stats.size > READ_FILE_SIZE_CAP) {
      throw new Error(
        `readTextFile: ${params.path} is ${stats.size} bytes, ` +
          `exceeds the ${READ_FILE_SIZE_CAP}-byte daemon cap. ` +
          `Tail/grep externally and feed the relevant slice instead.`,
      );
    }
    const content = await fs.readFile(params.path, 'utf8');
    if (typeof params.line === 'number' || typeof params.limit === 'number') {
      // ACP `ReadTextFileRequest.line` is 1-based per spec — clients passing
      // `{ line: 1, limit: 2 }` mean "the first two lines", not "skip the
      // first then take two". Convert to a 0-based slice index, clamping
      // values < 1 to 0 to be tolerant of unusual inputs.
      // ACP の `ReadTextFileRequest.line` は仕様上 1 始まり — `{ line: 1, limit: 2 }` を渡すクライアントは
      // 「最初の 2 行」を意味しており、「最初の 1 行を飛ばして 2 行取る」ではない。0 始まりの切り出し位置に
      // 変換し、1 未満の値は 0 に丸めて変わった入力にも寛容にする。
      const startLine = params.line ?? 1;
      const start = startLine > 0 ? startLine - 1 : 0;
      const end = params.limit != null ? start + params.limit : undefined;
      // Avoid `content.split('\n')` — allocating a per-line String[] for
      // a 100 MB file roughly doubles the memory footprint just to
      // extract a few lines. Manual scan walks `indexOf('\n', …)` only
      // until the end-of-range boundary is found, then slices a single
      // range of the original string. Stage 2 in-process replaces this
      // proxy entirely (the bridge stops reading user fs).
      // `content.split('\n')` は避ける — 100 MB のファイルで行ごとの String[] を確保すると、数行を取り出すだけで
      // メモリ使用量がおよそ倍になる。手動走査では範囲の終端が見つかるまで `indexOf('\n', …)` を進め、元の文字列から
      // 1 つの範囲だけを切り出す。Stage 2 のインプロセス化でこの代理実装は完全に置き換わる（ブリッジはユーザーの
      // FS を読まなくなる）。
      return { content: sliceLineRange(content, start, end) };
    }
    return { content };
  }
}

// ---------------------------------------------------------------------------
// A2UI-over-MCP extraction.
// Detection has to key off the server/tool identity rather than mime type:
// core's transformResourceBlock flattens EmbeddedResource blocks to `{text}`
// and drops the application/a2ui+json mimeType, so by the time the result
// reaches the bridge it is plain text of the form
// `<A2UI command JSON array>\n<fallback text>`.
// ---------------------------------------------------------------------------
// 日本語
// A2UI-over-MCP の抽出処理。
// 検出は MIME タイプではなくサーバー／ツールの識別子で行う必要がある: core の transformResourceBlock は
// EmbeddedResource ブロックを `{text}` に平坦化し、application/a2ui+json の mimeType を落とすので、結果が
// ブリッジに届く頃には `<A2UI コマンドの JSON 配列>\n<フォールバックテキスト>` という形のプレーンテキストになっている。
// 【補足】A2UI はエージェントが UI（フォームや選択肢など）を宣言的に描画させるためのコマンド形式。
// ここで抽出したコマンドは prepareSessionUpdateFrames() で `sessionUpdate:'a2ui'` フレームとして配信される。

/**
 * A2UI tool detection: prefer `_meta.serverId` (a server whose name contains
 * "a2ui" is treated as a UI server, so new tools added to that server need no
 * change here); tool-name matching is the fallback for legacy frames/replays
 * where serverId is absent.
 *
 * Exported for unit testing.
 *
 * 日本語
 * A2UI ツールの検出: `_meta.serverId` を優先する（名前に "a2ui" を含むサーバーは UI サーバーとして扱うので、
 * そのサーバーに新しいツールを追加してもここを変更する必要は無い）。ツール名での照合は、serverId を持たない
 * 古いフレームやリプレイ向けのフォールバック。
 *
 * ユニットテストのために export している。
 * 【補足】このコメントは直後の正規表現定数と isA2uiToolMeta() の両方の説明。正規表現は
 * `present_ui` 等の素の名前か、`mcp__server__present_ui` のような `__` 区切りの末尾に一致する。
 */
const A2UI_TOOL_RE = /(^|__)(present_ui|present_choices|a2ui_action)$/;
export function isA2uiToolMeta(meta?: {
  toolName?: string;
  serverId?: string;
}): boolean {
  if (!meta) return false;
  if (
    typeof meta.serverId === 'string' &&
    meta.serverId.toLowerCase().includes('a2ui')
  )
    return true;
  return typeof meta.toolName === 'string' && A2UI_TOOL_RE.test(meta.toolName);
}

/**
 * Extract the balanced JSON array at the start of the text; returns
 * [command array, remaining fallback text], or null when no array parses.
 *
 * Exported for unit testing.
 *
 * 日本語
 * テキスト先頭にある、括弧の対応がとれた JSON 配列を取り出す。[コマンド配列, 残りのフォールバックテキスト] を
 * 返し、配列として解析できなければ null を返す。
 *
 * ユニットテストのために export している。
 * 【補足】文字列リテラル内（inStr）とエスケープ（esc）を追跡しながら `[` と `]` の深さを数え、
 * 最初の配列の終端位置を見つけてから JSON.parse する簡易スキャナ。空配列は null 扱い。
 */
export function splitA2uiText(raw: string): [unknown[], string] | null {
  const s = raw.replace(/^\s+/, '');
  if (s[0] !== '[') return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  let end = -1;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === '[') depth++;
    else if (c === ']') {
      depth--;
      if (depth === 0) {
        end = i + 1;
        break;
      }
    }
  }
  if (end < 0) return null;
  try {
    const arr = JSON.parse(s.slice(0, end));
    if (!Array.isArray(arr) || arr.length === 0) return null;
    return [arr, s.slice(end).trim()];
  } catch {
    return null;
  }
}

/** Read the surfaceId off any of the four A2UI command kinds. （4 種類の A2UI コマンドのいずれからでも surfaceId を読み取る） */
function surfaceIdOf(c: unknown): string | undefined {
  const cmd = c as {
    createSurface?: { surfaceId?: string };
    updateComponents?: { surfaceId?: string };
    updateDataModel?: { surfaceId?: string };
    deleteSurface?: { surfaceId?: string };
  };
  return (
    cmd?.createSurface?.surfaceId ??
    cmd?.updateComponents?.surfaceId ??
    cmd?.updateDataModel?.surfaceId ??
    cmd?.deleteSurface?.surfaceId
  );
}

// 【補足】extractA2uiToolUpdate() の戻り値の型。
export interface A2uiExtraction {
  /** Commands grouped per surface, in first-appearance order. （サーフェスごとにまとめたコマンド。初出順） */
  surfaces: Array<{ surfaceId: string; commands: unknown[] }>;
  callId: string | undefined;
  /** Sanitized copy of the notification: the A2UI JSON in the tool-result text is replaced with the fallback text. （サニタイズ済みの通知のコピー: ツール結果テキスト中の A2UI JSON がフォールバックテキストに置き換えられている） */
  sanitizedParams: SessionNotification;
}

/**
 * If the notification is a `tool_call_update` from an A2UI tool whose result
 * carries an A2UI command array, extract the commands (grouped per surface)
 * and produce a sanitized notification; otherwise return null (the
 * notification is forwarded as-is).
 *
 * Exported for unit testing.
 *
 * 日本語
 * 通知が A2UI ツールからの `tool_call_update` で、その結果が A2UI コマンド配列を持つなら、コマンドを
 * （サーフェスごとにまとめて）取り出し、サニタイズ済みの通知を作る。そうでなければ null を返す
 * （通知はそのまま転送される）。
 *
 * ユニットテストのために export している。
 * 【補足】呼び出し元は BridgeClient.prepareSessionUpdateFrames()。
 */
export function extractA2uiToolUpdate(
  params: SessionNotification,
): A2uiExtraction | null {
  const update = (params as { update?: Record<string, unknown> }).update;
  if (!update || update['sessionUpdate'] !== 'tool_call_update') return null;
  const meta = update['_meta'] as
    | { toolName?: string; serverId?: string }
    | undefined;
  if (!isA2uiToolMeta(meta)) return null;

  // The result text lives at content[].content.text (ACP ToolCallContent
  // wraps one level); rawOutput mirrors the same text.
  // 結果テキストは content[].content.text にある（ACP の ToolCallContent が 1 段包んでいる）。rawOutput も同じテキストを持つ。
  const content = update['content'];
  if (!Array.isArray(content)) return null;
  let split: [unknown[], string] | null = null;
  let hitIndex = -1;
  for (let i = 0; i < content.length; i++) {
    const inner = (content[i] as { content?: { text?: unknown } })?.content;
    if (typeof inner?.text === 'string') {
      split = splitA2uiText(inner.text);
      if (split) {
        hitIndex = i;
        break;
      }
    }
  }
  if (!split) return null;
  const [commands, fallback] = split;

  // Group commands per surface (updateDataModel-only / deleteSurface-only
  // tool results are legal too). Commands without a surfaceId are dropped —
  // every A2UI server->client command carries one per the spec.
  // コマンドをサーフェスごとにまとめる（updateDataModel だけ／deleteSurface だけのツール結果も正当）。surfaceId を
  // 持たないコマンドは捨てる — 仕様上、A2UI のサーバー → クライアントのコマンドは必ず surfaceId を持つ。
  // 【補足】`grouped.get(sid)!` の `!` は非 null アサーション（undefined でないとコンパイラに伝える）。
  const order: string[] = [];
  const grouped = new Map<string, unknown[]>();
  for (const c of commands) {
    const sid = surfaceIdOf(c);
    if (!sid) {
      const shape =
        c && typeof c === 'object'
          ? Object.keys(c).join(',') || 'empty object'
          : typeof c;
      writeStderrLine(
        `a2ui: dropping command with unrecognized shape (${shape})`,
      );
      continue;
    }
    if (!grouped.has(sid)) {
      grouped.set(sid, []);
      order.push(sid);
    }
    grouped.get(sid)!.push(c);
  }
  const surfaces = order.map((sid) => ({
    surfaceId: sid,
    commands: grouped.get(sid)!,
  }));

  // Sanitize: JSON -> fallback text. The model already received the raw text
  // inside the ACP child; what is being cleaned here is the SSE/transcript copy.
  // サニタイズ: JSON → フォールバックテキスト。モデルは ACP 子プロセス内で生のテキストを既に受け取っている。
  // ここで掃除しているのは SSE／トランスクリプト用のコピー。
  const sanitizedText = fallback || '[A2UI surface rendered]';
  const sanitizedContent = content.map((block, i) =>
    i === hitIndex
      ? {
          ...(block as Record<string, unknown>),
          content: {
            ...((block as { content?: Record<string, unknown> }).content ?? {}),
            text: sanitizedText,
          },
        }
      : block,
  );
  const sanitizedUpdate: Record<string, unknown> = {
    ...update,
    content: sanitizedContent,
  };
  if (typeof update['rawOutput'] === 'string') {
    sanitizedUpdate['rawOutput'] = sanitizedText;
  }
  return {
    surfaces,
    callId:
      typeof update['toolCallId'] === 'string'
        ? update['toolCallId']
        : undefined,
    sanitizedParams: {
      ...(params as Record<string, unknown>),
      update: sanitizedUpdate,
    } as SessionNotification,
  };
}
