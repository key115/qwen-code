/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: サブエージェント（親セッションの agent ツールから起動される子エージェント）の
// 実行記録を、あたかも独立した「セッション」のようにクライアントへ見せる「仮想サブエージェントセッション」。
// - サブエージェントは ACP 上の本物のセッションではなく、
//   `<projectDir>/subagents/<親セッションID>/agent-<id>.jsonl`（正式な ChatRecord ログ）、
//   `agent-<id>.jsonl.stream`（実行中のみ存在する一時的なストリーミングテキスト）、
//   `agent-<id>.meta.json`（メタ情報）に書かれる（packages/core/src/agents/agent-transcript.ts）。
// - このモジュールはそれらのファイルをポーリングで読み、ACP の session_update イベントに変換して
//   EventBus で配信する。Web Shell はサブエージェントの詳細画面をこれで表示する。
// - 仮想セッション ID は `subagent.<base64url(親ID)>.<base64url(agentId)>` 形式。
// 呼び出し元: server.ts で VirtualSubagentSessions を 1 つ生成し、routes/session.ts が
// resolve()（ツール呼び出し ID → 仮想セッション）と load()（スナップショット取得）を、
// routes/sse-events.ts が subscribe()（SSE 購読）を呼ぶ。parseVirtualSubagentSessionId は通常セッション API で
// 仮想 ID を判別・拒否するのにも使われる。

import * as fs from 'node:fs/promises';
import { hostname } from 'node:os';
import { createReadStream } from 'node:fs';
import readline from 'node:readline';
import {
  getSubagentSessionDir,
  isProcessRunning,
  parseLineTolerant,
  read as readJsonl,
  readAgentMeta,
  Storage,
  type ChatRecord,
  type SessionTranscriptCursorState,
  type SessionTranscriptRecordPage,
} from '@qwen-code/qwen-code-core';
import {
  EventBus,
  type BridgeEvent,
  type EventBusSubscriberDiagnostic,
} from '@qwen-code/acp-bridge/eventBus';
import { createTranscriptMessageUpdate } from '@qwen-code/acp-bridge/transcriptReplay';
import { SessionNotFoundError } from '@qwen-code/acp-bridge/bridgeErrors';
import { replayTranscriptRecordPage } from '../acp-integration/session/history-replay-page.js';
import type { WorkspaceRuntime } from './workspace-registry.js';

// 【補足】定数: ID の接頭辞、ID 各部・全体の最大長、実行中のファイルポーリング間隔（250ms）、
// 購読者がいなくなってからターゲット（キャッシュ）を破棄するまでの保持時間（60 秒）。
const PREFIX = 'subagent.';
export const MAX_VIRTUAL_SESSION_ID_PART_LENGTH = 500;
const MAX_VIRTUAL_SESSION_ID_LENGTH = 2_000;
const POLL_INTERVAL_MS = 250;
const TARGET_RETENTION_MS = 60_000;

interface VirtualSubagentSessionKey {
  parentSessionId: string;
  agentId: string;
}

interface VirtualSubagentSubscribeOptions {
  signal: AbortSignal;
  lastEventId?: number;
  maxQueued?: number;
  onSubscriberDiagnostic?: (
    diagnostic: EventBusSubscriberDiagnostic,
  ) => boolean;
}

// 【補足】解決済みのサブエージェントタスク情報。outputFile は agent-<id>.jsonl のパス。
interface ResolvedAgentTask {
  id: string;
  title: string;
  outputFile: string;
  status: string;
  startTime: number;
  durationMs?: number;
  totalTokens?: number;
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
}

// 【補足】`.stream` ファイルの 1 行分。runId と round（エージェントの実行 ID とラウンド番号）が
// あれば、正式ログ側の同じラウンドとの重複除去に使う。古い形式では無いこともある。
interface AgentStreamRecord {
  v: 1;
  runId?: string;
  round?: number;
  text: string;
  thought: boolean;
  timestamp: number;
}

// 【補足】スナップショット作成時に読む上限位置（バイトオフセット）。正式ログと stream ファイルの両方。
interface TranscriptReadBounds {
  transcript: number;
  stream: number;
}

// 【補足】resolve() の戻り値。HTTP 応答としてクライアントに返される（仮想セッション ID、状態、トークン数など）。
export interface ResolvedVirtualSubagentSession {
  sessionId: string;
  taskId: string;
  title: string;
  status: string;
  durationMs?: number;
  totalTokens?: number;
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
}

interface ToolCallMetrics {
  status?: string;
  durationMs?: number;
  totalTokens?: number;
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
}

// 【補足】JSONL ファイルを 1 行ずつ読み、最初の user レコードのテキスト（＝サブエージェントへの
// 起動プロンプト）を返す。readline + `for await` でファイル全体を読み込まずにストリーム処理する。
// ファイルが無ければ undefined。旧形式の紐付け（findLegacyTaskByToolCall）で使う。
async function readFirstUserText(
  filePath: string,
): Promise<string | undefined> {
  const stream = createReadStream(filePath);
  const lines = readline.createInterface({
    input: stream,
    crlfDelay: Infinity,
  });
  try {
    for await (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      for (const record of parseLineTolerant<ChatRecord>(trimmed, filePath)) {
        if (record.type !== 'user') continue;
        return record.message?.parts?.find(
          (part) => typeof part.text === 'string',
        )?.text;
      }
    }
    return undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  } finally {
    lines.close();
    stream.destroy();
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null
    ? (value as Record<string, unknown>)
    : undefined;
}

function finiteNonNegative(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

// 【補足】ツール結果の状態表記をタスク状態の表記にそろえる（success→completed 等）。
function normalizeTaskStatus(status: unknown): string | undefined {
  if (typeof status !== 'string') return undefined;
  if (status === 'success') return 'completed';
  if (status === 'error') return 'failed';
  if (status === 'background') return 'running';
  return status;
}

function isTerminalTaskStatus(status: string | undefined): boolean {
  return (
    status === 'completed' ||
    status === 'failed' ||
    status === 'cancelled' ||
    status === 'canceled'
  );
}

// 【補足】2 つの状態のうち、終了状態（completed/failed/cancelled）を優先して返す。
// 親トランスクリプトの結果がまだ実行中でも、メタ情報側が終了済みならそちらを採用する。
export function preferTerminalTaskStatus(
  metricsStatus: string | undefined,
  selectedStatus: string,
): string {
  return !isTerminalTaskStatus(metricsStatus) &&
    isTerminalTaskStatus(selectedStatus)
    ? selectedStatus
    : (metricsStatus ?? selectedStatus);
}

function durationBetween(start: string, end?: string): number | undefined {
  if (!end) return undefined;
  const startTime = Date.parse(start);
  const endTime = Date.parse(end);
  return Number.isFinite(startTime) && Number.isFinite(endTime)
    ? Math.max(0, endTime - startTime)
    : undefined;
}

// 【補足】親セッションのレコードから、指定ツール呼び出しの結果（toolCallResult）を探し、
// 状態・所要時間・トークン数を取り出す。resultDisplay.executionSummary はサブエージェント実行の集計。
function findToolCallMetrics(
  records: readonly ChatRecord[],
  toolCallId: string,
): ToolCallMetrics {
  const toolResult = records.find(
    (record) => record.toolCallResult?.callId === toolCallId,
  )?.toolCallResult;
  const display = asRecord(toolResult?.resultDisplay);
  const summary = asRecord(display?.['executionSummary']);
  return {
    status:
      normalizeTaskStatus(display?.['status']) ??
      normalizeTaskStatus(toolResult?.status),
    durationMs: finiteNonNegative(summary?.['totalDurationMs']),
    totalTokens:
      finiteNonNegative(summary?.['totalTokens']) ??
      finiteNonNegative(display?.['tokenCount']),
    inputTokens: finiteNonNegative(summary?.['inputTokens']),
    outputTokens: finiteNonNegative(summary?.['outputTokens']),
    cachedTokens: finiteNonNegative(summary?.['cachedTokens']),
  };
}

// 【補足】ID の各部を base64url（URL やパスに安全な Base64）で符号化/復号する。
// 区切り文字 `.` を含む ID でも安全に連結できる。
function encodePart(value: string): string {
  return Buffer.from(value, 'utf8').toString('base64url');
}

function decodePart(value: string): string | undefined {
  try {
    return Buffer.from(value, 'base64url').toString('utf8');
  } catch {
    return undefined;
  }
}

// Parent ids reach filesystem paths, so they keep the strict charset;
// agent ids are comparison-only and may use the round-trippable space.
// 親 ID はファイルシステムのパスに使われるので厳格な文字集合を保つ。エージェント ID は比較にしか
// 使わないので、往復変換（符号化→復号）で元に戻る範囲なら何でもよい。
// 【補足】パスに使う値を厳しく制限するのは、`../` などによるパストラバーサルを防ぐため。
function isValidVirtualParentSessionId(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= MAX_VIRTUAL_SESSION_ID_PART_LENGTH &&
    /^[a-zA-Z0-9_-]+$/.test(value)
  );
}

function isValidVirtualAgentId(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= MAX_VIRTUAL_SESSION_ID_PART_LENGTH &&
    // Round-trip rejects lone surrogates: UTF-8 maps them to U+FFFD, so two
    // distinct agent ids would otherwise encode to the same session id.
    // 往復変換で孤立サロゲート（対になっていない UTF-16 サロゲート）を弾く: UTF-8 ではそれらが
    // U+FFFD に置き換わるため、そうしないと別々のエージェント ID が同じセッション ID に符号化されてしまう。
    decodePart(encodePart(value)) === value
  );
}

// 【補足】親セッション ID とエージェント ID から仮想セッション ID を作る。不正な部品や長すぎる ID は例外。
export function createVirtualSubagentSessionId(
  parentSessionId: string,
  agentId: string,
): string {
  if (
    !isValidVirtualParentSessionId(parentSessionId) ||
    !isValidVirtualAgentId(agentId)
  ) {
    throw new Error('Virtual subagent session ids require valid id parts');
  }
  const sessionId = `${PREFIX}${encodePart(parentSessionId)}.${encodePart(agentId)}`;
  if (sessionId.length > MAX_VIRTUAL_SESSION_ID_LENGTH) {
    throw new Error(
      `Virtual subagent session id exceeds ${MAX_VIRTUAL_SESSION_ID_LENGTH} characters`,
    );
  }
  return sessionId;
}

// 【補足】仮想セッション ID を分解する。仮想 ID でなければ undefined。復号した値を再符号化して
// 元の文字列と一致するか確かめ、同じ ID に複数の表記が存在しないようにしている（正規形の強制）。
export function parseVirtualSubagentSessionId(
  sessionId: string,
): VirtualSubagentSessionKey | undefined {
  if (
    !sessionId.startsWith(PREFIX) ||
    sessionId.length > MAX_VIRTUAL_SESSION_ID_LENGTH
  ) {
    return undefined;
  }
  const parts = sessionId.slice(PREFIX.length).split('.');
  if (parts.length !== 2) return undefined;
  const parentPart = parts[0]!;
  const agentPart = parts[1]!;
  const parentSessionId = decodePart(parentPart);
  const agentId = decodePart(agentPart);
  if (
    !parentSessionId ||
    !agentId ||
    !isValidVirtualParentSessionId(parentSessionId) ||
    !isValidVirtualAgentId(agentId) ||
    encodePart(parentSessionId) !== parentPart ||
    encodePart(agentId) !== agentPart
  ) {
    return undefined;
  }
  return { parentSessionId, agentId };
}

// 【補足】リプレイ処理（replayTranscriptRecordPage）が要求するカーソル状態を形式的に作る。
// 仮想セッションでは実ファイルの識別情報は使わないので dev/ino は 0。
function replayCursorState(
  sessionId: string,
  position: number,
  leafUuid: string,
  startTime: string,
  lastUpdated: string,
): SessionTranscriptCursorState {
  return {
    v: 1,
    sessionId,
    fileIdentity: { dev: 0, ino: 0 },
    snapshotSize: position,
    position,
    leafUuid,
    startTime,
    lastUpdated,
  };
}

// 【補足】1 つの仮想サブエージェントセッションの実体。ファイルを差分読み込みしてイベントバスに流す。
// 主な状態:
// - bus: 購読者へ配信するイベントバス（再送用リング 1024 件、購読者上限 8）。
// - events: 最初のスナップショットを渡すまでに溜めたイベント。snapshotDelivered で 1 度きり。
// - offset / streamOffset: 正式ログと stream ファイルの読み込み済みバイト位置。
// - transcriptIdentity / streamIdentity: `dev:ino`。ファイルが置き換わったら最初から読み直す。
// - canonicalThroughTimestamp / completedStreamRounds / streamedRounds / streamRunIds /
//   legacyStreamedSinceCanonical: stream（速報）と正式ログ（確定）の重複表示を防ぐための記録。
// - refreshPromise / snapshotPromise: 非同期処理を直列化するための Promise チェーン（簡易ミューテックス）。
// - pollTimer: 実行中に購読者がいる間だけ動くポーリング。retentionTimer: 購読者ゼロ後の破棄タイマー。
class VirtualSubagentTarget {
  private readonly bus = new EventBus(1_024, 8);
  private readonly events: BridgeEvent[] = [];
  private snapshotDelivered = false;
  private offset = 0;
  private transcriptIdentity: string | undefined;
  private streamOffset = 0;
  private streamIdentity: string | undefined;
  private streamReady = false;
  private canonicalThroughTimestamp = 0;
  private readonly completedStreamRounds = new Set<string>();
  private readonly streamedRounds = new Set<string>();
  private readonly streamRunIds = new Set<string>();
  private legacyStreamedSinceCanonical = false;
  private replayState: unknown;
  private initialized = false;
  private refreshPromise: Promise<void> = Promise.resolve();
  private snapshotPromise: Promise<void> = Promise.resolve();
  private pollTimer: NodeJS.Timeout | undefined;
  private subscribers = 0;
  private retentionTimer: NodeJS.Timeout | undefined;

  constructor(
    readonly sessionId: string,
    readonly parentSessionId: string,
    readonly task: ResolvedAgentTask,
    private readonly workspaceCwd: string,
    private readonly onExpired: () => void,
  ) {}

  // 【補足】タスク状態を更新する。実行中でなくなったらポーリングを止め、最後に 1 回読み込んで
  // 終了直前の記録を取りこぼさないようにする（`void` は Promise を待たないことの明示）。
  updateStatus(status: string): void {
    const wasRunning = this.task.status === 'running';
    this.task.status = status;
    if (status !== 'running' && this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
    if (wasRunning && status !== 'running') {
      void this.refreshLive().catch(() => undefined);
    }
  }

  private rememberEvent(event: BridgeEvent | undefined): void {
    if (event && !this.snapshotDelivered) this.events.push(event);
  }

  private resetCanonicalState(): void {
    this.offset = 0;
    this.replayState = undefined;
    this.canonicalThroughTimestamp = 0;
    this.completedStreamRounds.clear();
    this.streamRunIds.clear();
    this.streamedRounds.clear();
    this.legacyStreamedSinceCanonical = false;
  }

  private resetStreamState(): void {
    this.streamOffset = 0;
    this.completedStreamRounds.clear();
    this.streamRunIds.clear();
    this.streamedRounds.clear();
    this.legacyStreamedSinceCanonical = false;
  }

  // 【補足】正式ログ（.jsonl）の未読部分を読み、ChatRecord の配列で返す。
  // - ファイルが置き換わった（inode 変化）か縮んだ場合は状態をリセットして先頭から読み直す。
  // - 最後の改行までだけを処理し、書きかけの行は次回に回す（追記中のファイルを安全に読むため）。
  // - endOffset が指定されれば、その位置までしか読まない（スナップショットの時点固定）。
  private async readNewRecords(endOffset?: number): Promise<ChatRecord[]> {
    let handle: fs.FileHandle | undefined;
    try {
      handle = await fs.open(this.task.outputFile, 'r');
      const stat = await handle.stat();
      const identity = `${stat.dev}:${stat.ino}`;
      if (
        (this.transcriptIdentity !== undefined &&
          this.transcriptIdentity !== identity) ||
        stat.size < this.offset
      ) {
        this.resetCanonicalState();
      }
      this.transcriptIdentity = identity;
      const size = Math.min(stat.size, endOffset ?? stat.size);
      if (size <= this.offset) return [];
      const bytes = Buffer.alloc(size - this.offset);
      const { bytesRead } = await handle.read(
        bytes,
        0,
        bytes.length,
        this.offset,
      );
      const chunk = bytes.subarray(0, bytesRead);
      const lastNewline = chunk.lastIndexOf(0x0a);
      if (lastNewline < 0) return [];
      const complete = chunk.subarray(0, lastNewline + 1);
      this.offset += complete.length;
      return complete
        .toString('utf8')
        .split('\n')
        .flatMap((line) => {
          const trimmed = line.trim();
          return trimmed
            ? parseLineTolerant<ChatRecord>(trimmed, this.task.outputFile)
            : [];
        });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        if (this.transcriptIdentity !== undefined) {
          this.transcriptIdentity = undefined;
          this.resetCanonicalState();
        }
        return [];
      }
      throw error;
    } finally {
      await handle?.close();
    }
  }

  // 【補足】`.stream`（実行中の速報テキスト）の未読部分を読み、アシスタントメッセージのイベントとして
  // 直接バスに publish する。重複除去のルール:
  // - runId:round があり、そのラウンドが正式ログで既に確定済み（completedStreamRounds）なら捨てる。
  // - 旧形式（round なし）は正式ログの最終時刻以前のものを捨てる。初回読み込み時は旧形式を再送しない。
  // 配信したラウンドは streamedRounds に記録し、後で正式ログ側の同じラウンドを捨てるのに使う。
  // stream ファイルが消えた（ENOENT、エージェント終了で削除）ら関連状態をクリアする。
  private async readStreamUpdates(endOffset?: number): Promise<void> {
    const replayingExisting = !this.streamReady;
    this.streamReady = true;
    const filePath = `${this.task.outputFile}.stream`;
    let handle: fs.FileHandle | undefined;
    try {
      handle = await fs.open(filePath, 'r');
      const stat = await handle.stat();
      const identity = `${stat.dev}:${stat.ino}`;
      if (
        this.streamIdentity !== undefined &&
        this.streamIdentity !== identity
      ) {
        this.resetStreamState();
      }
      this.streamIdentity = identity;
      if (stat.size < this.streamOffset) this.resetStreamState();
      const size = Math.min(stat.size, endOffset ?? stat.size);
      if (size <= this.streamOffset) return;
      const bytes = Buffer.alloc(size - this.streamOffset);
      const { bytesRead } = await handle.read(
        bytes,
        0,
        bytes.length,
        this.streamOffset,
      );
      const chunk = bytes.subarray(0, bytesRead);
      const lastNewline = chunk.lastIndexOf(0x0a);
      if (lastNewline < 0) return;
      const complete = chunk.subarray(0, lastNewline + 1);
      this.streamOffset += complete.length;
      const records = complete
        .toString('utf8')
        .split('\n')
        .flatMap((line) => {
          const trimmed = line.trim();
          return trimmed
            ? parseLineTolerant<AgentStreamRecord>(trimmed, filePath)
            : [];
        });
      for (const record of records) {
        if (
          record.v !== 1 ||
          typeof record.text !== 'string' ||
          typeof record.timestamp !== 'number'
        ) {
          continue;
        }
        const roundKey =
          typeof record.runId === 'string' && typeof record.round === 'number'
            ? `${record.runId}:${record.round}`
            : undefined;
        if (typeof record.runId === 'string') {
          this.streamRunIds.add(record.runId);
        }
        if (
          (roundKey
            ? this.completedStreamRounds.has(roundKey)
            : record.timestamp <= this.canonicalThroughTimestamp) ||
          (replayingExisting && typeof record.round !== 'number')
        ) {
          continue;
        }
        const event = this.bus.publish({
          type: 'session_update',
          data: createTranscriptMessageUpdate({
            role: 'assistant',
            text: record.text,
            timestamp: record.timestamp,
            ...(record.thought ? { thought: true } : {}),
          }),
        });
        this.rememberEvent(event);
        if (roundKey) this.streamedRounds.add(roundKey);
        else this.legacyStreamedSinceCanonical = true;
      }
      for (const completed of this.completedStreamRounds) {
        const runId = completed.slice(0, completed.lastIndexOf(':'));
        if (!this.streamRunIds.has(runId)) {
          this.completedStreamRounds.delete(completed);
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      this.streamIdentity = undefined;
      this.streamOffset = 0;
      this.streamRunIds.clear();
      this.streamedRounds.clear();
      this.legacyStreamedSinceCanonical = false;
    } finally {
      await handle?.close();
    }
  }

  // 【補足】正式ログの新しいレコードを読み、イベント化して配信する 1 回分の処理。
  // 1. 確定したアシスタントのラウンドを completedStreamRounds と canonicalThroughTimestamp に記録する。
  // 2. 既に stream 経由で配信済みのラウンドのレコードは除外する（同じ本文を 2 回表示しないため）。
  //    ただしツール呼び出し（functionCall）を含むレコードは残す。
  // 3. 残りを 1 ページとして replayTranscriptRecordPage に通し、session_update に変換する。
  //    リプレイの内部状態（replayState）はカーソル経由で受け取り、次回に引き継ぐ。
  // 4. 初回はバスに「リプレイ用の初期イベント」として seed し、2 回目以降は通常の publish で配信する。
  // アロー関数のプロパティにしているのは、this を束縛したまま他から渡せるようにするため【推測】。
  private refreshOnce = async (endOffset?: number): Promise<void> => {
    let records = await this.readNewRecords(endOffset);
    if (records.length === 0) {
      this.initialized = true;
      return;
    }
    for (const record of records) {
      if (
        record.type === 'assistant' &&
        (record.usageMetadata !== undefined ||
          record.message?.parts?.some((part) => typeof part.text === 'string'))
      ) {
        if (
          typeof record.agentRunId === 'string' &&
          typeof record.agentRound === 'number'
        ) {
          this.completedStreamRounds.add(
            `${record.agentRunId}:${record.agentRound}`,
          );
        }
        const timestamp = Date.parse(record.timestamp);
        if (Number.isFinite(timestamp)) {
          this.canonicalThroughTimestamp = Math.max(
            this.canonicalThroughTimestamp,
            timestamp,
          );
        }
      }
    }
    if (this.streamedRounds.size > 0 || this.legacyStreamedSinceCanonical) {
      records = records.filter((record) => {
        const roundKey =
          typeof record.agentRunId === 'string' &&
          typeof record.agentRound === 'number'
            ? `${record.agentRunId}:${record.agentRound}`
            : undefined;
        if (roundKey && this.streamedRounds.delete(roundKey)) return false;
        if (
          !this.legacyStreamedSinceCanonical ||
          record.type !== 'assistant' ||
          record.message?.parts?.some((part) => part.functionCall)
        ) {
          return true;
        }
        this.legacyStreamedSinceCanonical = false;
        return false;
      });
      if (records.length === 0) {
        this.initialized = true;
        return;
      }
    }
    const startTime = records[0]?.timestamp ?? new Date().toISOString();
    const lastUpdated =
      records[records.length - 1]?.timestamp ?? new Date().toISOString();
    const page: SessionTranscriptRecordPage = {
      sessionId: this.sessionId,
      filePath: this.task.outputFile,
      records,
      gaps: [],
      hasMore: true,
      replay: this.replayState,
      startTime,
      lastUpdated,
      nextCursorState: replayCursorState(
        this.sessionId,
        this.offset,
        records[records.length - 1]?.uuid ?? '',
        startTime,
        lastUpdated,
      ),
    };
    let nextReplayState: unknown;
    const replay = await replayTranscriptRecordPage({
      sessionId: this.sessionId,
      page,
      encodeCursor: (state) => {
        nextReplayState = state.replay;
        return 'virtual-subagent-replay';
      },
    });
    this.replayState = nextReplayState;
    const inputs = replay.updates.map((update) => ({
      type: 'session_update',
      data: update,
    }));
    const published = this.initialized
      ? inputs.flatMap((input) => {
          const event = this.bus.publish(input);
          return event ? [event] : [];
        })
      : this.bus.seedReplayEvents(inputs);
    if (!this.snapshotDelivered) this.events.push(...published);
    this.initialized = true;
  };

  // 【補足】正式ログ → （実行中なら）stream ファイルの順に読む。
  private refreshAt(bounds?: TranscriptReadBounds): Promise<void> {
    return this.refreshOnce(bounds?.transcript).then(async () => {
      if (this.task.status === 'running') {
        await this.readStreamUpdates(bounds?.stream);
      }
    });
  }

  // 【補足】読み込み処理を直列化する。前の処理の成否に関係なく（catch で握りつぶして）次の work を
  // 繋げ、refreshPromise は常に成功で終わる Promise にしておく。ポーリングと購読開始などが同時に
  // ファイルを読んでオフセットが壊れるのを防ぐ。
  private enqueueRefresh<T>(work: () => Promise<T>): Promise<T> {
    const result = this.refreshPromise.catch(() => undefined).then(work);
    this.refreshPromise = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  refreshLive(): Promise<void> {
    return this.enqueueRefresh(() => this.refreshAt());
  }

  // 【補足】現時点の両ファイルのサイズを取得する（存在しなければ 0）。
  private async captureReadBounds(): Promise<TranscriptReadBounds> {
    const size = async (filePath: string): Promise<number> => {
      try {
        return (await fs.stat(filePath)).size;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
        throw error;
      }
    };
    const [transcript, stream] = await Promise.all([
      size(this.task.outputFile),
      size(`${this.task.outputFile}.stream`),
    ]);
    return { transcript, stream };
  }

  // 【補足】ロード応答用のスナップショットを作る。
  // - 初回: 読み込んで溜めた events をそのまま返す（以後は溜めない）。
  // - 2 回目以降: 溜めたイベントはもう無いので、使い捨ての別ターゲットを作って、同じ時点
  //   （captureReadBounds）までを最初から読み直したイベント列を返す。自身も同じ時点まで進め、
  //   lastEventId（以降の購読の起点）を揃える。
  private async createSnapshotOnce(): Promise<{
    events: BridgeEvent[];
    lastEventId: number;
  }> {
    if (!this.snapshotDelivered) {
      await this.refreshLive();
      const snapshot = [...this.events];
      this.events.length = 0;
      this.snapshotDelivered = true;
      return { events: snapshot, lastEventId: this.bus.lastEventId };
    }
    return this.enqueueRefresh(async () => {
      const bounds = await this.captureReadBounds();
      const target = new VirtualSubagentTarget(
        this.sessionId,
        this.parentSessionId,
        this.task,
        this.workspaceCwd,
        () => undefined,
      );
      await target.refreshAt(bounds);
      await this.refreshAt(bounds);
      return {
        events: [...target.events],
        lastEventId: this.bus.lastEventId,
      };
    });
  }

  // 【補足】スナップショット作成も Promise チェーンで直列化する。
  private createSnapshot(): Promise<{
    events: BridgeEvent[];
    lastEventId: number;
  }> {
    const snapshot = this.snapshotPromise.then(() => this.createSnapshotOnce());
    this.snapshotPromise = snapshot.then(
      () => undefined,
      () => undefined,
    );
    return snapshot;
  }

  // 【補足】`POST /session/:id/load` 相当の応答を作る。通常セッションのロード応答と同じ形に合わせ、
  // compactedReplay にスナップショットのイベントを入れる。購読者がいなければ破棄タイマーを開始する。
  async load(clientId?: string) {
    const snapshot = await this.createSnapshot();
    if (this.subscribers === 0) this.scheduleRetention();
    return {
      sessionId: this.sessionId,
      workspaceCwd: this.workspaceCwd,
      attached: true,
      ...(clientId ? { clientId } : {}),
      createdAt: new Date(this.task.startTime).toISOString(),
      hasActivePrompt: this.task.status === 'running',
      state: {},
      compactedReplay: snapshot.events,
      liveJournal: [],
      historyHasMore: false,
      lastEventId: snapshot.lastEventId,
    };
  }

  // 【補足】購読の本体。`async *` は非同期ジェネレーター（for await で 1 件ずつ取り出せる関数）。
  // 1. 破棄タイマーを止め、購読者数を増やす。
  // 2. 最新まで読み込み、未配信のスナップショット用イベントは破棄する（購読で受け取るため）。
  // 3. 実行中ならポーリングタイマーを開始（unref でプロセス終了を妨げない）。
  // 4. `yield*` でイベントバスの購読をそのまま委譲する。
  // 5. 購読終了時（finally、クライアント切断や中断シグナルを含む）に購読者数を減らし、
  //    ゼロならポーリングを止めて破棄タイマーを開始する。
  private async *iterate(
    opts: VirtualSubagentSubscribeOptions,
  ): AsyncIterableIterator<BridgeEvent> {
    if (this.retentionTimer) {
      clearTimeout(this.retentionTimer);
      this.retentionTimer = undefined;
    }
    this.subscribers++;
    try {
      await this.refreshLive();
      if (!this.snapshotDelivered) {
        this.events.length = 0;
        this.snapshotDelivered = true;
      }
      if (this.task.status === 'running' && !this.pollTimer) {
        this.pollTimer = setInterval(() => {
          void this.refreshLive().catch(() => undefined);
        }, POLL_INTERVAL_MS);
        this.pollTimer.unref();
      }
      yield* this.bus.subscribe(opts);
    } finally {
      this.subscribers--;
      if (this.subscribers === 0) {
        if (this.pollTimer) clearInterval(this.pollTimer);
        this.pollTimer = undefined;
        this.scheduleRetention();
      }
    }
  }

  // 【補足】`[Symbol.asyncIterator]` を持つオブジェクトは for await で反復できる（Java の Iterable 相当）。
  // 反復を始めるたびに新しい iterate() が呼ばれる。
  subscribe(opts: VirtualSubagentSubscribeOptions): AsyncIterable<BridgeEvent> {
    return {
      [Symbol.asyncIterator]: () => this.iterate(opts),
    };
  }

  // 【補足】TARGET_RETENTION_MS 後に onExpired（キャッシュからの削除）を呼ぶ。
  private scheduleRetention(): void {
    if (this.retentionTimer) clearTimeout(this.retentionTimer);
    this.retentionTimer = setTimeout(this.onExpired, TARGET_RETENTION_MS);
    this.retentionTimer.unref();
  }
}

// 【補足】仮想サブエージェントセッションの管理者（公開 API）。`workspaceId:sessionId` をキーに
// VirtualSubagentTarget をキャッシュする。server.ts で 1 つだけ生成される。
export class VirtualSubagentSessions {
  private readonly targets = new Map<string, VirtualSubagentTarget>();

  // 【補足】親セッションのサブエージェントタスクを探す。
  // 1. まず稼働中のブリッジに親セッションのタスク一覧を問い合わせる（ライブ情報）。
  //    親セッションが稼働していなければ（session_not_found）次へ。
  // 2. 見つからなければディスク上の `subagents/<親ID>/*.meta.json` を走査する。
  //    メタ情報が running でも、同じホスト上の所有プロセスが既に死んでいれば failed とみなす
  //    （フォアグラウンドのサブエージェントが異常終了したケース）。
  // predicate で ID やツール呼び出し ID による一致条件を呼び出し側が指定する。
  private async findTask(
    runtime: WorkspaceRuntime,
    parentSessionId: string,
    predicate: (task: {
      kind: string;
      id: string;
      outputFile?: string;
      toolUseId?: string;
    }) => boolean,
  ): Promise<ResolvedAgentTask | undefined> {
    const status = await runtime.bridge
      .getSessionTasksStatus(parentSessionId)
      .catch((error: unknown) => {
        if (
          error instanceof SessionNotFoundError &&
          error.code === 'session_not_found'
        )
          return undefined;
        throw error;
      });
    const task = status?.tasks.find(
      (candidate) =>
        candidate.kind === 'agent' &&
        typeof candidate.outputFile === 'string' &&
        predicate(candidate),
    );
    if (task?.kind === 'agent' && task.outputFile) {
      return {
        id: task.id,
        title: task.label,
        outputFile: task.outputFile,
        status: task.status,
        startTime: task.startTime,
        durationMs:
          task.stats?.durationMs ??
          (task.endTime === undefined
            ? undefined
            : Math.max(0, task.endTime - task.startTime)),
        totalTokens: task.stats?.totalTokens,
      };
    }

    const projectDir = Storage.runWithResolvedRuntimeBaseDir(
      runtime.sessionRuntimeBaseDir,
      () => new Storage(runtime.workspaceCwd).getProjectDir(),
    );
    const sessionDir = getSubagentSessionDir(projectDir, parentSessionId);
    let names: string[];
    try {
      names = await fs.readdir(sessionDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
    for (const name of names) {
      if (!name.endsWith('.meta.json')) continue;
      const metaPath = `${sessionDir}/${name}`;
      const meta = readAgentMeta(metaPath);
      if (
        !meta ||
        !predicate({
          kind: 'agent',
          id: meta.agentId,
          toolUseId: meta.toolUseId,
          outputFile: metaPath.slice(0, -'.meta.json'.length) + '.jsonl',
        })
      ) {
        continue;
      }
      return {
        id: meta.agentId,
        title: meta.description || meta.agentType,
        outputFile: metaPath.slice(0, -'.meta.json'.length) + '.jsonl',
        status:
          meta.status === 'running' &&
          meta.isBackgrounded === false &&
          meta.workflowOwner?.hostname === hostname() &&
          !isProcessRunning(meta.workflowOwner.pid)
            ? 'failed'
            : (meta.status ?? 'completed'),
        startTime: Number.isFinite(Date.parse(meta.createdAt))
          ? Date.parse(meta.createdAt)
          : Date.now(),
        durationMs: durationBetween(meta.createdAt, meta.lastUpdatedAt),
      };
    }
    return undefined;
  }

  private async findLegacyTaskByToolCall(
    runtime: WorkspaceRuntime,
    parentSessionId: string,
    toolCallId: string,
  ): Promise<ResolvedAgentTask | undefined> {
    // Pre-toolUseId transcripts cannot be linked exactly. This score is only a
    // best-effort compatibility path and identical parallel launches may tie.
    // toolUseId が記録される前のトランスクリプトは正確には紐付けられない。このスコアは
    // ベストエフォートの互換経路にすぎず、同一内容の並列起動では同点になりうる。
    // 【補足】手順: 親トランスクリプトから該当ツール呼び出し（agent ツール）の引数を取り出し、
    // 各サブエージェントのメタ情報と照合して点数を付ける（プロンプト一致 8 点、説明一致 4 点、
    // 種類一致 2 点、起動時刻が 60 秒以内なら 1 点）。最高点（同点なら時刻差が小さい方）を選び、
    // 親トランスクリプト側の結果からメトリクスを補う。
    const projectDir = Storage.runWithResolvedRuntimeBaseDir(
      runtime.sessionRuntimeBaseDir,
      () => new Storage(runtime.workspaceCwd).getProjectDir(),
    );
    const parentRecords = await readJsonl<ChatRecord>(
      `${projectDir}/chats/${parentSessionId}.jsonl`,
    );
    let root:
      | {
          timestamp: number;
          description?: string;
          prompt?: string;
          agentType?: string;
        }
      | undefined;
    for (const record of parentRecords) {
      for (const part of record.message?.parts ?? []) {
        const call = part.functionCall;
        if (call?.id !== toolCallId || call.name !== 'agent') continue;
        const args = call.args;
        root = {
          timestamp: Date.parse(record.timestamp),
          ...(typeof args?.['description'] === 'string'
            ? { description: args['description'] }
            : {}),
          ...(typeof args?.['prompt'] === 'string'
            ? { prompt: args['prompt'] }
            : {}),
          ...(typeof args?.['subagent_type'] === 'string'
            ? { agentType: args['subagent_type'] }
            : {}),
        };
        break;
      }
      if (root) break;
    }
    if (!root) return undefined;

    const sessionDir = getSubagentSessionDir(projectDir, parentSessionId);
    let names: string[];
    try {
      names = await fs.readdir(sessionDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
    const candidates: Array<
      ResolvedAgentTask & { score: number; delta: number }
    > = [];
    for (const name of names) {
      if (!name.endsWith('.meta.json')) continue;
      const metaPath = `${sessionDir}/${name}`;
      const meta = readAgentMeta(metaPath);
      if (!meta) continue;
      const outputFile = metaPath.slice(0, -'.meta.json'.length) + '.jsonl';
      const launchPrompt = await readFirstUserText(outputFile);
      let score = 0;
      if (root.prompt && launchPrompt === root.prompt) score += 8;
      if (root.description && meta.description === root.description) score += 4;
      if (root.agentType && meta.agentType === root.agentType) score += 2;
      const startTime = Date.parse(meta.createdAt);
      const delta = Math.abs(startTime - root.timestamp);
      if (Number.isFinite(delta) && delta <= 60_000) score += 1;
      if (score === 0) continue;
      candidates.push({
        id: meta.agentId,
        title: meta.description || meta.agentType,
        outputFile,
        status: meta.status ?? 'completed',
        startTime: Number.isFinite(startTime) ? startTime : Date.now(),
        durationMs: durationBetween(meta.createdAt, meta.lastUpdatedAt),
        score,
        delta,
      });
    }
    candidates.sort((a, b) => b.score - a.score || a.delta - b.delta);
    const selected = candidates[0];
    if (!selected) return undefined;
    const metrics = findToolCallMetrics(parentRecords, toolCallId);
    return {
      ...selected,
      status: preferTerminalTaskStatus(metrics.status, selected.status),
      durationMs: metrics.durationMs ?? selected.durationMs,
      totalTokens: metrics.totalTokens ?? selected.totalTokens,
      inputTokens: metrics.inputTokens ?? selected.inputTokens,
      outputTokens: metrics.outputTokens ?? selected.outputTokens,
      cachedTokens: metrics.cachedTokens ?? selected.cachedTokens,
    };
  }

  // 【補足】親セッションのトランスクリプト全体を読み、指定ツール呼び出しのメトリクスを得る。
  private async readParentToolCallMetrics(
    runtime: WorkspaceRuntime,
    parentSessionId: string,
    toolCallId: string,
  ): Promise<ToolCallMetrics> {
    const projectDir = Storage.runWithResolvedRuntimeBaseDir(
      runtime.sessionRuntimeBaseDir,
      () => new Storage(runtime.workspaceCwd).getProjectDir(),
    );
    const records = await readJsonl<ChatRecord>(
      `${projectDir}/chats/${parentSessionId}.jsonl`,
    );
    return findToolCallMetrics(records, toolCallId);
  }

  // 【補足】親セッション ID とツール呼び出し ID（Web Shell 上のサブエージェントカード）から、
  // 仮想セッション情報を解決する。完了済みなら親トランスクリプトのメトリクスを優先し、
  // 新形式で見つからなければ旧形式の推定紐付けを試す。キャッシュ済みターゲットの状態も更新する。
  // `task ??= x` は task が null/undefined のときだけ代入する（Null 合体代入）。
  async resolve(
    runtime: WorkspaceRuntime,
    parentSessionId: string,
    toolCallId: string,
  ): Promise<ResolvedVirtualSubagentSession | undefined> {
    let task = await this.findTask(
      runtime,
      parentSessionId,
      (candidate) =>
        // /fork has no parent transcript tool call, so its task ID is the
        // stable reference used by Web Shell.
        // /fork には親トランスクリプト上のツール呼び出しが無いので、タスク ID が Web Shell の使う
        // 安定した参照になる。
        candidate.id === toolCallId ||
        candidate.toolUseId === toolCallId ||
        candidate.id.endsWith(`-${toolCallId}`),
    );
    const metrics =
      task && task.status !== 'running'
        ? await this.readParentToolCallMetrics(
            runtime,
            parentSessionId,
            toolCallId,
          )
        : undefined;
    task ??= await this.findLegacyTaskByToolCall(
      runtime,
      parentSessionId,
      toolCallId,
    );
    if (!task) return undefined;
    const sessionId = createVirtualSubagentSessionId(parentSessionId, task.id);
    const status = task.status;
    this.targets
      .get(`${runtime.workspaceId}:${sessionId}`)
      ?.updateStatus(status);
    return {
      sessionId,
      taskId: task.id,
      title: task.title,
      status,
      durationMs: metrics?.durationMs ?? task.durationMs,
      totalTokens: metrics?.totalTokens ?? task.totalTokens,
      inputTokens: metrics?.inputTokens ?? task.inputTokens,
      outputTokens: metrics?.outputTokens ?? task.outputTokens,
      cachedTokens: metrics?.cachedTokens ?? task.cachedTokens,
    };
  }

  // 【補足】仮想セッション ID に対応するターゲットを取得または作成する。await の後に再度
  // キャッシュを確認しているのは、同時リクエストで重複作成しないため（await 中に他方が登録しうる）。
  private async getTarget(
    runtime: WorkspaceRuntime,
    sessionId: string,
  ): Promise<VirtualSubagentTarget | undefined> {
    const targetKey = `${runtime.workspaceId}:${sessionId}`;
    const cached = this.targets.get(targetKey);
    if (cached) return cached;
    const key = parseVirtualSubagentSessionId(sessionId);
    if (!key) return undefined;
    const task = await this.findTask(
      runtime,
      key.parentSessionId,
      (candidate) => candidate.id === key.agentId,
    );
    if (!task) return undefined;
    const existing = this.targets.get(targetKey);
    if (existing) return existing;
    const target = new VirtualSubagentTarget(
      sessionId,
      key.parentSessionId,
      task,
      runtime.workspaceCwd,
      () => this.targets.delete(targetKey),
    );
    this.targets.set(targetKey, target);
    return target;
  }

  async load(runtime: WorkspaceRuntime, sessionId: string, clientId?: string) {
    return (await this.getTarget(runtime, sessionId))?.load(clientId);
  }

  async subscribe(
    runtime: WorkspaceRuntime,
    sessionId: string,
    opts: VirtualSubagentSubscribeOptions,
  ): Promise<AsyncIterable<BridgeEvent> | undefined> {
    return (await this.getTarget(runtime, sessionId))?.subscribe(opts);
  }
}
