/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 *
 * 日本語
 * バックグラウンドのサブエージェントごとの会話記録です。
 * 各エージェントのファイルは <projectDir>/subagents/<sessionId>/ に並びます。agent-<id>.jsonl は ChatRecord 形式の正式なイベントログです。モデルが進捗を知るために read_file で読み、通知 XML の <output-file> もこのファイルを指します。agent-<id>.meta.json は agentType、description、親セッションと親エージェントの ID、createdAt を保持する補助ファイルです。agent-<id>.jsonl.stream は配信中の一時テキストで、記録処理を閉じると削除します。
 * @fileoverview Per-agent transcript for background subagents.
 *
 * Each background subagent produces two sibling files under
 * `<projectDir>/subagents/<sessionId>/`:
 *
 *   agent-<id>.jsonl       — canonical, ChatRecord-shaped event log;
 *                            the model reads this via read_file to check
 *                            in-flight progress and <output-file> in the
 *                            notification XML points here
 *   agent-<id>.meta.json   — sidecar with agentType, description, parent
 *                            session/agent IDs, createdAt
 *   agent-<id>.jsonl.stream — transient live text, removed when the writer
 *                            closes
 */

import {
  TOOL_LIFECYCLE_DRAIN_MS,
  type ToolLifecycleEvent,
} from '../telemetry/tool-lifecycle.js';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  AgentEventType,
  type AgentEventEmitter,
  type AgentToolCallEvent,
  type AgentToolOutputUpdateEvent,
  type AgentToolResponsesFinalizedEvent,
  type AgentRoundTextEvent,
  type AgentStreamTextEvent,
  type AgentExternalMessageEvent,
} from './runtime/agent-events.js';
import type {
  AgentBootstrapRecordPayload,
  ChatRecord,
} from '../services/chatRecordingService.js';
import { ToolNames } from '../tools/tool-names.js';
import { MAX_SUBAGENT_DEPTH_LIMIT } from '../config/config.js';
import type { Config, SandboxConfig } from '../config/config.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { getCachedGitBranch } from '../utils/gitUtils.js';
import { _recoverObjectsFromLine } from '../utils/jsonl-utils.js';
import type { Content } from '@google/genai';
import type { SubagentExecutorSpec } from '../subagents/types.js';
import type {
  AgentCompletionStats,
  BackgroundActivity,
} from './background-tasks.js';

const debugLogger = createDebugLogger('AGENT_TRANSCRIPT');
const MAX_PENDING_STREAM_BYTES = 64 * 1024;
// Kept in sync by hand with MAX_RECENT_ACTIVITIES in background-tasks.ts.
// That module imports patchAgentMeta from this one, so importing the constant
// back would turn a type-only edge into a runtime import cycle.
//
// 日本語
// background-tasks.ts の MAX_RECENT_ACTIVITIES と手動でそろえます。
// メタデータを更新する patchAgentMeta をそのモジュールがここから読み込むため、
// 逆方向に定数を読み込むと、型の依存だけだった関係が実行時の循環インポートになります。
const MAX_PERSISTED_RECENT_ACTIVITIES = 10;

export function sanitizeFilenameComponent(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]/g, '_');
}

/** Root dir holding every session's subagent transcripts: `<projectDir>/subagents/`. （全セッションのサブエージェント会話記録があるルートは <projectDir>/subagents/ です。） */
export function getSubagentsRootDir(projectDir: string): string {
  return path.join(projectDir, 'subagents');
}

/**
 * Returns the directory holding all subagent transcripts for a given session.
 * Layout: `<projectDir>/subagents/<sessionId>/`.
 *
 * TODO: this path is part of the model-facing contract via `<output-file>` in
 * the task-notification XML. When a second background task kind lands (e.g. a
 * shell pool), migrate to `<projectDir>/tasks/<sessionId>/<kind>-<id>.jsonl`
 * so the namespace generalizes. Update `read-file.ts` auto-allow accordingly.
 *
 * 日本語
 * 指定のセッションで全サブエージェントの会話記録を保持するディレクトリを返します。配置は <projectDir>/subagents/<sessionId>/ です。
 * このパスはタスク通知 XML の <output-file> を通じてモデルが利用します。シェルのプールなど二種類目のバックグラウンドタスクを追加する際は、種類ごとに区別できるよう <projectDir>/tasks/<sessionId>/<kind>-<id>.jsonl へ移し、read-file.ts の自動許可も更新します。
 */
export function getSubagentSessionDir(
  projectDir: string,
  sessionId: string,
): string {
  // Sanitize sessionId defensively (UUIDs are safe; resumed/external IDs
  // could carry path-traversal bytes).
  //
  // 日本語
  // sessionId をファイルパスに使う前に処理します。
  // UUID は問題ありませんが、再開時や外部から受け取った ID でもディレクトリの範囲を守るためです。
  return path.join(
    getSubagentsRootDir(projectDir),
    sanitizeFilenameComponent(sessionId),
  );
}

/** Returns the canonical JSONL transcript path. （正式な JSONL 会話記録のパスを返します。） */
export function getAgentJsonlPath(
  projectDir: string,
  sessionId: string,
  agentId: string,
): string {
  return path.join(
    getSubagentSessionDir(projectDir, sessionId),
    `agent-${sanitizeFilenameComponent(agentId)}.jsonl`,
  );
}

/** Returns the sidecar metadata file path. （補助メタデータファイルのパスを返します。） */
export function getAgentMetaPath(
  projectDir: string,
  sessionId: string,
  agentId: string,
): string {
  return path.join(
    getSubagentSessionDir(projectDir, sessionId),
    `agent-${sanitizeFilenameComponent(agentId)}.meta.json`,
  );
}

export interface AgentMeta {
  agentId: string;
  agentType: string;
  description: string;
  /** SessionId of the user session that launched this agent. （このエージェントを起動したユーザーセッションの SessionId です。） */
  parentSessionId: string;
  /** Tool call in the parent session that launched this agent. （このエージェントを起動した親セッション内のツール呼び出しです。） */
  toolUseId?: string;
  /** AgentId of the launching subagent for nested forks; null for top-level. （入れ子の分岐を起動したサブエージェントの AgentId です。最上位では null です。） */
  parentAgentId: string | null;
  /** ISO 8601 creation time. （ISO 8601 形式の作成時刻です。） */
  createdAt: string;
  /**
   * Persisted lifecycle status. Background-resume discovery treats
   * `running` as resumable work that was interrupted by process exit.
   *
   * 日本語
   * 永続化したライフサイクルの状態です。バックグラウンドの再開対象を探すとき、running はプロセスの終了で中断され、再開できる作業として扱います。
   */
  status?: 'running' | 'completed' | 'failed' | 'cancelled' | 'paused';
  /**
   * Whether the original launch ran asynchronously. Completed entries are
   * restored only when this is explicitly true so legacy foreground sidecars
   * are never exposed as reusable background agents.
   *
   * 日本語
   * 当初の起動を非同期で実行したかどうかです。完了済みの項目は明示的に true の場合にだけ復元し、従来の前景起動の補助ファイルを再利用可能なバックグラウンドエージェントとして公開しないようにします。
   */
  isBackgrounded?: boolean;
  /** Workflow children have no background registry entry to attest liveness. （ワークフローの子には、動作中であることを確認できるバックグラウンドのレジストリ項目がありません。） */
  workflowOwner?: { pid: number; hostname: string };
  /** Container launches use this legacy field so older readers refuse resume. （コンテナー内で起動した場合はこの旧フィールドを使い、古い読み取り処理も再開を拒否できるようにします。） */
  isolation?: 'worktree' | 'container';
  executionBackend?: 'container';
  workspaceIsolation?: 'worktree';
  /** ISO 8601 timestamp of the latest lifecycle transition. （ライフサイクルが最後に変化した時点の ISO 8601 形式の日時です。） */
  lastUpdatedAt?: string;
  /** Resolved approval mode used when the agent was launched. （エージェントの起動時に解決した承認モードです。） */
  resolvedApprovalMode?: string;
  /** Set at launch for a run that is never continued: a restart restores
   *
   * 日本語
   * 続行できない実行を起動するときに理由を設定します。再起動後はこの理由を持つ、再開できないタスクとして復元します。
   * it as a task that cannot be resumed, for this reason. */
  resumeBlockedReason?: string;
  /**
   * Immutable launch-time execution policy for a restricted fork.
   * Legacy absence allows every tool except the mandatory interaction-tool
   * exclusion; an empty list means deny-all.
   *
   * 日本語
   * 制限付きの分岐に対し、起動時に確定した実行ポリシーです。従来の記録で値がなければ、常に除く対話ツール以外を許可します。空のリストは全て拒否する指定です。
   */
  executionAllowedTools?: string[];
  /**
   * Launch-time per-agent tool blocklist of a fork, persisted beside
   * `executionAllowedTools`: the resume path rebuilds the fork's toolConfig
   * from this sidecar alone, so dropping it would let a backgrounded fork
   * resume past the blocklist — the only thing bounding a wildcard allowlist
   * entry such as `mcp__*`. Legacy absence means no blocklist.
   *
   * 日本語
   * 分岐の起動時にエージェント単位で適用したツール拒否リストです。executionAllowedTools と同じ補助ファイルに書き込みます。再開時はそのファイルだけで分岐の toolConfig を再構築するので、拒否リストを落とすとバックグラウンドから再開したときに元の制限が失われます。許可リストがワイルドカードを含む場合も制限を維持します。従来の記録で値がなければ拒否リストはありません。
   */
  disallowedTools?: string[];
  /** Launch-time CLI/runtime flags that should survive process restart. （プロセスの再起動後も保持する、起動時の CLI とランタイムのフラグです。） */
  persistedCliFlags?: AgentPersistedCliFlags;
  /** Canonical subagent config name used to recreate this agent. （このエージェントを再構築する際に使うサブエージェント設定の正式名です。） */
  subagentName?: string;
  /** External launch provenance; transcript replay cannot restore its session. （外部から起動した経緯を保持します。会話記録を再生してもそのセッションを復元できません。） */
  executor?: SubagentExecutorSpec['kind'];
  /** UI hint preserved for resumed task rows. （再開したタスクの行に保持する UI の表示用情報です。） */
  agentColor?: string;
  /** Number of explicit resume attempts performed so far. （これまでに明示的に試した再開の回数です。） */
  resumeCount?: number;
  /**
   * Nesting depth at launch time; restored on background/foreground resume
   * via {@link normalizeResumedAgentDepth} — never trust the raw value.
   *
   * 日本語
   * 起動時の入れ子の深さです。前景およびバックグラウンドの再開では normalizeResumedAgentDepth で値を検証してから復元します。
   */
  depth?: number;
  /**
   * Concrete model ID this agent runs with. Persisted so a process-restart
   * recovery can enforce per-model concurrency caps on the revive path.
   *
   * 日本語
   * このエージェントを実行する具体的なモデル ID です。プロセスの再起動後に復元する際もモデル単位の同時実行数の上限を適用できるように、永続化します。
   */
  model?: string;
  /** Last terminal error, if any. （終了時の最後のエラーです。エラーがあった場合に保持します。） */
  lastError?: string;
  /** This run belongs to an opted-in Session Workflow revision. （この実行は明示的に有効にした Session Workflow のリビジョンに属します。） */
  sessionWorkflow?: boolean;
  /** Terminal execution summary, when the run reached a known terminal state. （既知の終了状態に達した実行の、終了時の要約です。） */
  stats?: AgentCompletionStats;
  /** Capped terminal snapshot of the most recent tool activities. （終了時に直近のツール操作を件数上限付きで控えた値です。） */
  recentActivities?: BackgroundActivity[];
}

export interface AgentTraceNode {
  agentId: string;
  agentType: string;
  description: string;
  parentSessionId: string;
  parentAgentId: string | null;
  rootAgentId: string;
  toolUseId?: string;
  depth?: number;
  status?: AgentMeta['status'];
  createdAt: string;
  lastUpdatedAt?: string;
  lastError?: string;
  lineageState: 'complete' | 'orphaned' | 'cycle';
}

export interface AgentTrace {
  nodes: AgentTraceNode[];
  rootAgentIds: string[];
  warnings: string[];
}

const TRACE_WARNING_LIMIT = 20;
export const MAX_AGENT_TRACE_NODES = 2_000;
const TRACE_READ_CONCURRENCY = 8;

export async function readAgentTrace(
  projectDir: string,
  sessionId: string,
  rootAgentId?: string,
): Promise<AgentTrace> {
  const dir = getSubagentSessionDir(projectDir, sessionId);
  const warnings: string[] = [];
  let discovered: string[];
  try {
    discovered = (await fs.promises.readdir(dir))
      .filter((name) => name.endsWith('.meta.json'))
      .sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { nodes: [], rootAgentIds: [], warnings: [] };
    }
    throw error;
  }

  const fileNames = discovered.slice(0, MAX_AGENT_TRACE_NODES);
  if (discovered.length > MAX_AGENT_TRACE_NODES) {
    warnings.push(
      `Trace contains more than ${MAX_AGENT_TRACE_NODES} metadata files; results were truncated`,
    );
  }

  const metas = new Map<string, AgentMeta>();
  for (
    let offset = 0;
    offset < fileNames.length;
    offset += TRACE_READ_CONCURRENCY
  ) {
    const batch = fileNames.slice(offset, offset + TRACE_READ_CONCURRENCY);
    await Promise.all(
      batch.map(async (fileName) => {
        try {
          const parsed = JSON.parse(
            await fs.promises.readFile(path.join(dir, fileName), 'utf8'),
          ) as AgentMeta;
          if (
            typeof parsed.agentId !== 'string' ||
            parsed.agentId.length === 0 ||
            typeof parsed.agentType !== 'string' ||
            typeof parsed.description !== 'string' ||
            typeof parsed.createdAt !== 'string' ||
            !Number.isFinite(Date.parse(parsed.createdAt)) ||
            (parsed.parentAgentId !== null &&
              typeof parsed.parentAgentId !== 'string') ||
            (parsed.toolUseId !== undefined &&
              typeof parsed.toolUseId !== 'string') ||
            (parsed.depth !== undefined && !Number.isFinite(parsed.depth)) ||
            (parsed.status !== undefined &&
              ![
                'running',
                'paused',
                'completed',
                'failed',
                'cancelled',
              ].includes(parsed.status)) ||
            (parsed.lastUpdatedAt !== undefined &&
              (typeof parsed.lastUpdatedAt !== 'string' ||
                !Number.isFinite(Date.parse(parsed.lastUpdatedAt)))) ||
            (parsed.lastError !== undefined &&
              typeof parsed.lastError !== 'string') ||
            parsed.parentSessionId !== sessionId ||
            path.basename(
              getAgentMetaPath(projectDir, sessionId, parsed.agentId),
            ) !== fileName
          ) {
            throw new Error('invalid agent metadata identity');
          }
          metas.set(parsed.agentId, parsed);
        } catch (error) {
          if (warnings.length < TRACE_WARNING_LIMIT) {
            warnings.push(
              `${fileName}: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }
      }),
    );
  }

  const nodes = [...metas.values()]
    .sort(
      (left, right) =>
        left.createdAt.localeCompare(right.createdAt) ||
        left.agentId.localeCompare(right.agentId),
    )
    .map((meta): AgentTraceNode => {
      let cursor = meta;
      const lineage: string[] = [];
      const positions = new Map<string, number>();
      let lineageState: AgentTraceNode['lineageState'] = 'complete';
      let cycleRoot: string | undefined;
      while (cursor.parentAgentId !== null) {
        const previousPosition = positions.get(cursor.agentId);
        if (previousPosition !== undefined) {
          lineageState = 'cycle';
          cycleRoot = [...lineage.slice(previousPosition)].sort()[0];
          break;
        }
        positions.set(cursor.agentId, lineage.length);
        lineage.push(cursor.agentId);
        const parent = metas.get(cursor.parentAgentId);
        if (!parent) {
          lineageState = 'orphaned';
          break;
        }
        cursor = parent;
      }
      const resolvedRoot =
        lineageState === 'cycle'
          ? (cycleRoot ?? cursor.agentId)
          : cursor.agentId;
      return {
        agentId: meta.agentId,
        agentType: meta.agentType,
        description: meta.description,
        parentSessionId: meta.parentSessionId,
        parentAgentId: meta.parentAgentId,
        rootAgentId: resolvedRoot,
        ...(meta.toolUseId ? { toolUseId: meta.toolUseId } : {}),
        ...(meta.depth !== undefined ? { depth: meta.depth } : {}),
        ...(meta.status ? { status: meta.status } : {}),
        createdAt: meta.createdAt,
        ...(meta.lastUpdatedAt ? { lastUpdatedAt: meta.lastUpdatedAt } : {}),
        ...(meta.lastError ? { lastError: meta.lastError } : {}),
        lineageState,
      };
    });
  const filtered = rootAgentId
    ? nodes.filter((node) => node.rootAgentId === rootAgentId)
    : nodes;
  return {
    nodes: filtered,
    rootAgentIds: [...new Set(filtered.map((node) => node.rootAgentId))].sort(),
    warnings,
  };
}

export interface AgentPersistedCliFlags {
  /** Mirrors resolvedApprovalMode; kept here so the restored flag set is explicit. （resolvedApprovalMode と同じ値です。復元するフラグの一覧にも明示します。） */
  approvalMode?: string;
  bare?: boolean;
  safeMode?: boolean;
  sandbox?: SandboxConfig | null;
  screenReader?: boolean;
  model?: string;
  authType?: string;
  baseUrl?: string;
  maxSessionTurns?: number;
  maxToolCalls?: number;
  /**
   * Launch-time nesting cap. Interprets the persisted `depth` — without it a
   * nested agent launched under a lower cap would resume after restart under
   * the new session's (or default) cap and regain spawn capacity.
   *
   * Always a normalized 1–100 integer when written by this codebase; the
   * resume path still re-normalizes because the sidecar is a plain JSON
   * file a malformed or hand-edited copy of which can carry anything.
   *
   * 日本語
   * 起動時の入れ子の上限です。保存済みの depth を解釈する際に使います。起動時の上限が低かったエージェントに、再起動後の新しいセッションの上限や既定値を適用してしまうと、子の起動が再び可能になります。
   * このコードが書き込む値は正規化済みの 1～100 の整数です。補助ファイルは通常の JSON で、破損や手作業の変更もあり得るため、再開時に正規化し直します。
   */
  maxSubagentDepth?: number;
}

/**
 * Normalizes a persisted launch depth read from an agent sidecar before it
 * is pinned via the `runWithAgentContext` depthOverride. The sidecar is a
 * plain JSON file, so a malformed or hand-edited value must not mint spawn
 * capacity: a negative depth (or `-1e309`, which parses to -Infinity) would
 * make `canSpawnNestedAgent()` pass for every cap.
 *
 * Absent values return undefined (the resume frame derives its depth as a
 * fresh launch). Anything but an integer within 0–{@link
 * MAX_SUBAGENT_DEPTH_LIMIT} fails CLOSED to the limit: the resumed agent
 * keeps running but cannot spawn — clamping a corrupt value down to 0 would
 * fail open by granting full spawn capacity.
 *
 * 日本語
 * エージェントの補助ファイルに保存した起動時の深さを、runWithAgentContext の depthOverride に渡す前に正規化します。破損や手動編集による値で、子の起動権限が増えないようにします。
 * 値がなければ undefined を返し、再開時のコンテキストは新規起動と同じように深さを計算します。0 から MAX_SUBAGENT_DEPTH_LIMIT までの整数以外は安全側に倒して上限を適用します。再開したエージェントは実行を続けられますが、子は起動できません。
 */
export function normalizeResumedAgentDepth(
  value: number | undefined,
): number | undefined {
  if (value == null) return undefined;
  return Number.isInteger(value) &&
    value >= 0 &&
    value <= MAX_SUBAGENT_DEPTH_LIMIT
    ? value
    : MAX_SUBAGENT_DEPTH_LIMIT;
}

/**
 * Best-effort — a failed sidecar write must not break the agent launch path.
 *
 * 日本語
 * 補助ファイルの書き込みに失敗しても、エージェントの起動は続けます。
 */
export function writeAgentMeta(metaPath: string, meta: AgentMeta): void {
  const tempPath = `${metaPath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    fs.mkdirSync(path.dirname(metaPath), { recursive: true });
    fs.writeFileSync(tempPath, JSON.stringify(meta, null, 2), 'utf8');
    fs.renameSync(tempPath, metaPath);
  } catch (error) {
    try {
      fs.unlinkSync(tempPath);
    } catch {
      // Best-effort cleanup after the write failed.
      //
      // 日本語
      // 書き込み失敗後に可能な範囲で片付けます。
    }
    debugLogger.warn(`Failed to write agent meta sidecar ${metaPath}:`, error);
    return;
  }
  try {
    const now = new Date();
    fs.utimesSync(path.dirname(metaPath), now, now);
  } catch (error) {
    debugLogger.warn(
      `Failed to refresh agent session directory for ${metaPath}:`,
      error,
    );
  }
}

export function readAgentMeta(metaPath: string): AgentMeta | undefined {
  try {
    return JSON.parse(fs.readFileSync(metaPath, 'utf8')) as AgentMeta;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      debugLogger.warn(`Failed to read agent meta sidecar ${metaPath}:`, error);
    }
    return undefined;
  }
}

export async function readAgentMetaAsync(
  metaPath: string,
  options?: { throwOnReadError?: boolean },
): Promise<AgentMeta | undefined> {
  let contents: string;
  try {
    contents = await fs.promises.readFile(metaPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      debugLogger.warn(`Failed to read agent meta sidecar ${metaPath}:`, error);
      if (options?.throwOnReadError) throw error;
    }
    return undefined;
  }
  try {
    return JSON.parse(contents) as AgentMeta;
  } catch (error) {
    debugLogger.warn(`Failed to read agent meta sidecar ${metaPath}:`, error);
    return undefined;
  }
}

export function patchAgentMeta(
  metaPath: string,
  updates: Partial<AgentMeta>,
): AgentMeta | undefined {
  const current = readAgentMeta(metaPath);
  if (!current) return undefined;
  const next: AgentMeta = {
    ...current,
    ...updates,
  };
  writeAgentMeta(metaPath, next);
  return next;
}

/**
 * Returns the JSON-safe terminal summary persisted in an agent sidecar.
 * Legacy sidecars simply omit these optional fields.
 *
 * 日本語
 * 補助ファイルに保存した、JSON で表現できる終了時の要約を返します。従来のファイルはこれらの任意フィールドを持ちません。
 */
export function getAgentMetaTerminalSummary(
  stats?: AgentCompletionStats,
  recentActivities?: readonly BackgroundActivity[],
): Pick<AgentMeta, 'stats' | 'recentActivities'> {
  const candidateStats = stats as unknown as
    | Record<string, unknown>
    | undefined;
  const normalizedStats =
    candidateStats &&
    Number.isFinite(candidateStats['totalTokens']) &&
    Number.isFinite(candidateStats['outputTokens']) &&
    Number.isFinite(candidateStats['toolUses']) &&
    Number.isFinite(candidateStats['durationMs'])
      ? {
          totalTokens: candidateStats['totalTokens'] as number,
          outputTokens: candidateStats['outputTokens'] as number,
          toolUses: candidateStats['toolUses'] as number,
          durationMs: candidateStats['durationMs'] as number,
        }
      : undefined;
  const normalizedActivities = Array.isArray(recentActivities)
    ? recentActivities.filter(
        (activity): activity is BackgroundActivity =>
          activity !== null &&
          typeof activity === 'object' &&
          typeof activity.name === 'string' &&
          typeof activity.description === 'string' &&
          Number.isFinite(activity.at),
      )
    : undefined;

  return {
    ...(normalizedStats ? { stats: normalizedStats } : {}),
    ...(normalizedActivities
      ? {
          recentActivities: normalizedActivities
            .slice(-MAX_PERSISTED_RECENT_ACTIVITIES)
            .map(({ name, description, at }) => ({ name, description, at })),
        }
      : {}),
  };
}

export function readLastTranscriptRecordUuidSync(
  jsonlPath: string,
): string | null {
  try {
    const raw = fs.readFileSync(jsonlPath, 'utf8');
    const lines = raw.split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      const trimmed = lines[i]?.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as ChatRecord;
        return parsed.uuid ?? null;
      } catch {
        const recovered = _recoverObjectsFromLine<ChatRecord>(trimmed);
        const lastRecovered = recovered[recovered.length - 1];
        if (lastRecovered?.uuid) {
          return lastRecovered.uuid;
        }
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      debugLogger.warn(
        `Failed to read last transcript record UUID from ${jsonlPath}:`,
        error,
      );
    }
  }
  return null;
}

export interface AttachJsonlOptions {
  /** Subagent identifier — populated on every record. （サブエージェント ID です。各記録に設定します。） */
  agentId: string;
  /** Display name (subagent type), e.g. "explore". （サブエージェント種別の表示名です。たとえば "explore" です。） */
  agentName?: string;
  /** UI hint. （UI の表示用情報です。） */
  agentColor?: string;
  /** Parent user-session UUID — recorded as `sessionId` on every record. （親のユーザーセッションの UUID です。各記録に sessionId として保存します。） */
  sessionId: string;
  /** cwd at launch time, for resume context. （起動時の作業ディレクトリです。再開時のコンテキストに使います。） */
  cwd: string;
  /** CLI version for compatibility tracking. （互換性の確認に使う CLI のバージョンです。） */
  version: string;
  /** Optional git branch at launch time. （起動時の Git ブランチです。指定がない場合もあります。） */
  gitBranch?: string;
  /**
   * Launching prompt — recorded as the first `user`-role record so the
   * transcript is self-describing. Empty/omitted seeds nothing.
   *
   * 日本語
   * 起動時のプロンプトです。会話記録だけで依頼内容が分かるよう、最初の user ロールの記録として保存します。空または未指定なら記録を作りません。
   */
  initialUserPrompt?: string;
  /**
   * Exact bootstrap history that seeded the agent before its first runtime
   * turn. Used by transcript-first resume to reconstruct fork context.
   *
   * 日本語
   * ランタイムの最初のターンより前にエージェントへ渡した、初期化用の履歴です。会話記録を優先して再開するときに分岐のコンテキストを再構築します。
   */
  bootstrapHistory?: Content[];
  /**
   * Launching prompt that should be treated as the first model-facing task
   * prompt during transcript-based resume. For forks this may differ from the
   * bootstrap's visible user directive (e.g. `Begin.` vs full boilerplate).
   *
   * 日本語
   * 会話記録から再開する際に、モデルへ最初の作業依頼として渡す起動プロンプトです。分岐では、初期化時にユーザーへ表示する指示と異なる場合があります。たとえば表示上の指示が Begin. で、実際の依頼が定型文を含む全文である場合です。
   */
  launchTaskPrompt?: string;
  /**
   * When true, continue appending onto an existing transcript rather than
   * starting a fresh UUID chain.
   *
   * 日本語
   * true の場合は UUID の連鎖を新しく始めず、既存の会話記録に追記します。
   */
  appendToExisting?: boolean;
  /**
   * Optional explicit parent UUID to use for the first appended record.
   * Resume flows pass the last stable transcript UUID here so new records
   * branch away from any dangling tail produced by an interrupted turn.
   *
   * 日本語
   * 最初に追記する記録の親 UUID を明示できます。再開処理は最後に確定した会話記録の UUID を渡します。中断したターンの随伴記録が末尾に残っていても、新しい記録は最後に確定した位置から分岐します。
   */
  initialParentUuid?: string | null;
  /**
   * 1-based attempt number when this attach resumes a transcript after a
   * failed attempt (2+). Seeds an `agent_retry` system marker at the seam so
   * the retry is visible on disk. Not implied by `appendToExisting` —
   * background resume also appends without being a retry.
   *
   * 日本語
   * 失敗後の再試行で記録処理を取り付け直す場合に渡す、1 から数えた試行番号です。2 以上の値になります。切り替わる箇所に agent_retry のシステム記録を入れ、再試行がディスク上で分かるようにします。バックグラウンドの再開は再試行でなくても追記するため、appendToExisting だけでは決まりません。
   */
  retryAttempt?: number;
}

/** Path + options pair for {@link attachJsonlTranscriptWriter}. （attachJsonlTranscriptWriter に渡すパスとオプションの組です。） */
export interface AgentTranscriptAttachTarget {
  jsonlPath: string;
  options: AttachJsonlOptions;
}

/**
 * Single owner of the agent-transcript attach contract: the JSONL path plus
 * the launch metadata shared by every attach site (AgentTool's foreground
 * and background launches, workflow dispatch, background resume). Each site
 * layers its extras on top, so a new launch-metadata field added here lands
 * in every transcript instead of only the sites that happened to be updated.
 *
 * The path follows the merged `sessionId` — the live session by default;
 * background resume overrides it with the persisted parent session.
 *
 * 日本語
 * 会話記録の取り付けで共有する JSONL のパスと起動メタデータを一か所で定義します。AgentTool の前景とバックグラウンドの起動、ワークフローからの起動、バックグラウンドの再開のそれぞれが、共通部分の上に個別の値を加えます。起動メタデータのフィールドをここに足すと、更新した呼び出し箇所だけでなくすべての会話記録に反映されます。
 * パスは統合した sessionId を基にします。既定は進行中のセッションで、バックグラウンドの再開では保存済みの親セッションを指定します。
 */
export function buildAgentTranscriptAttach(
  config: Config,
  agentId: string,
  extras?: Partial<AttachJsonlOptions>,
): AgentTranscriptAttachTarget {
  const projectRoot = config.getProjectRoot();
  const options: AttachJsonlOptions = {
    agentId,
    sessionId: config.getSessionId(),
    cwd: projectRoot,
    version: config.getCliVersion() || 'unknown',
    gitBranch: getCachedGitBranch(projectRoot),
    ...extras,
  };
  return {
    jsonlPath: getAgentJsonlPath(
      config.storage.getProjectDir(),
      options.sessionId,
      options.agentId,
    ),
    options,
  };
}

export interface AttachJsonlTranscriptResult {
  /** Removes the event listeners and closes the file handle. Idempotent. （イベントリスナーの登録を解除し、ファイルハンドルを閉じます。繰り返し呼んでも同じ結果です。） */
  cleanup: () => void;
}

/**
 * Subscribes to an AgentEventEmitter and appends ChatRecord-shaped JSONL
 * lines to `jsonlPath`. Maintains a parentUuid chain so consumers can walk
 * the transcript tree the same way they walk the main session log.
 *
 * Holds a single append-mode fd for the lifetime of the writer so streaming
 * tools (which can fire many TOOL_CALL events per round) avoid
 * an open+write+close syscall storm. The fd is opened lazily on the first
 * write so callers that attach but never produce a record don't materialize
 * an empty file.
 *
 * 日本語
 * AgentEventEmitter を購読して、ChatRecord 形式の JSONL を jsonlPath へ追記します。parentUuid の連鎖を保存し、メインセッションのログと同じ方法で会話記録のツリーをたどれるようにします。
 * 記録処理が動く間は追記用のファイル記述子を一つだけ保持します。一ラウンドに多数の TOOL_CALL イベントを送るツールでも、書くたびにファイルを開いて閉じずに済みます。最初の書き込みまでファイルを開かないため、記録が一件も発生しなければ空のファイルは作りません。
 */
export function attachJsonlTranscriptWriter(
  emitter: AgentEventEmitter,
  jsonlPath: string,
  options: AttachJsonlOptions,
): AttachJsonlTranscriptResult {
  let lastUuid: string | null =
    options.initialParentUuid !== undefined
      ? options.initialParentUuid
      : options.appendToExisting
        ? readLastTranscriptRecordUuidSync(jsonlPath)
        : null;
  let fd: number | null = null;
  let streamFd: number | null = null;
  const streamPath = `${jsonlPath}.stream`;
  const streamRunId = randomUUID();
  let pendingStreamText = '';
  let pendingStreamBytes = 0;
  let streamFlushTimer: NodeJS.Timeout | null = null;
  let openFailed = false;

  try {
    fs.rmSync(streamPath, { force: true });
  } catch (error) {
    debugLogger.warn(
      `Failed to reset streaming transcript ${streamPath}:`,
      error,
    );
  }

  const ensureOpen = (): boolean => {
    if (fd !== null) return true;
    if (openFailed) return false;
    try {
      fs.mkdirSync(path.dirname(jsonlPath), { recursive: true });
      fd = fs.openSync(jsonlPath, 'a');
      return true;
    } catch (error) {
      debugLogger.warn(`Failed to open JSONL transcript ${jsonlPath}:`, error);
      openFailed = true;
      return false;
    }
  };

  const baseFields = (type: ChatRecord['type']) => ({
    uuid: randomUUID(),
    parentUuid: lastUuid,
    sessionId: options.sessionId,
    timestamp: new Date().toISOString(),
    type,
    cwd: options.cwd,
    version: options.version,
    gitBranch: options.gitBranch,
    agentId: options.agentId,
    agentName: options.agentName,
    agentColor: options.agentColor,
    isSidechain: true,
  });

  const append = (record: ChatRecord) => {
    if (!ensureOpen()) return;
    try {
      fs.writeSync(fd!, JSON.stringify(record) + '\n');
      lastUuid = record.uuid;
    } catch (error) {
      debugLogger.warn(`Failed to append JSONL record to ${jsonlPath}:`, error);
    }
  };

  const flushStreamText = () => {
    streamFlushTimer = null;
    if (!pendingStreamText) return;
    const text = pendingStreamText;
    pendingStreamText = '';
    pendingStreamBytes = 0;
    try {
      if (streamFd === null) {
        fs.mkdirSync(path.dirname(jsonlPath), { recursive: true });
        streamFd = fs.openSync(streamPath, 'w');
      }
      fs.writeSync(streamFd, text);
    } catch (error) {
      debugLogger.warn(
        `Failed to append streaming transcript ${streamPath}:`,
        error,
      );
    }
  };

  const appendStreamText = (event: AgentStreamTextEvent) => {
    const record = `${JSON.stringify({
      v: 1,
      runId: event.runId ?? streamRunId,
      round: event.round,
      text: event.text,
      thought: event.thought === true,
      timestamp: event.timestamp,
    })}\n`;
    pendingStreamText += record;
    pendingStreamBytes += Buffer.byteLength(record);
    if (pendingStreamBytes >= MAX_PENDING_STREAM_BYTES) {
      if (streamFlushTimer !== null) {
        clearTimeout(streamFlushTimer);
        streamFlushTimer = null;
      }
      flushStreamText();
      return;
    }
    if (streamFlushTimer === null) {
      streamFlushTimer = setTimeout(flushStreamText, 100);
      streamFlushTimer.unref();
    }
  };

  const onRoundText = (event: AgentRoundTextEvent) => {
    const parts = [
      ...(event.thoughtText
        ? [{ text: event.thoughtText, thought: true }]
        : []),
      ...(event.text ? [{ text: event.text }] : []),
    ];
    if (parts.length === 0 && !event.usageMetadata) return;
    append({
      ...baseFields('assistant'),
      message: { role: 'model', parts },
      usageMetadata: event.usageMetadata,
      agentRunId: event.runId ?? streamRunId,
      agentRound: event.round,
    });
  };

  const sessionReadiness = new Map<string, boolean>();
  const recordSessionReadiness = (callId: string, ready: boolean) => {
    if (sessionReadiness.get(callId) === ready) return;
    sessionReadiness.set(callId, ready);
    recordSystem('agent_session_ready', {
      callId,
      subagentSessionReady: ready,
    });
  };

  const recordedLifecycle = new Set<string>();
  const pendingLifecycle = new Set<string>();
  let cleanedUp = false;
  let drainTimer: ReturnType<typeof setTimeout> | undefined;
  const closeLifecycle = () => {
    if (drainTimer) clearTimeout(drainTimer);
    drainTimer = undefined;
    emitter.off(AgentEventType.TOOL_RESULT, onToolResult);
    emitter.off(AgentEventType.TOOL_OUTPUT_UPDATE, onToolOutputUpdate);
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        /* best effort （失敗しても処理を続けます。） */
      }
      fd = null;
    }
  };
  const recordLifecycle = (event: ToolLifecycleEvent | undefined) => {
    if (!event || (cleanedUp && !pendingLifecycle.has(event.executionId)))
      return;
    const key = `${event.executionId}:${event.phase}`;
    if (recordedLifecycle.has(key)) return;
    recordedLifecycle.add(key);
    if (event.phase === 'started') pendingLifecycle.add(event.executionId);
    else pendingLifecycle.delete(event.executionId);
    if (recordedLifecycle.size > 512)
      recordedLifecycle.delete(recordedLifecycle.values().next().value!);
    append({
      ...baseFields('system'),
      subtype: 'ui_telemetry',
      systemPayload: { uiEvent: { ...event, 'event.name': 'tool_lifecycle' } },
    });
    if (cleanedUp && pendingLifecycle.size === 0) closeLifecycle();
  };
  const onToolResult = (event: { lifecycle?: ToolLifecycleEvent }) =>
    recordLifecycle(event.lifecycle);
  const onToolOutputUpdate = (event: AgentToolOutputUpdateEvent) => {
    recordLifecycle(event.lifecycle);
    if (cleanedUp) return;
    const output = event.outputChunk;
    if (
      typeof output === 'object' &&
      output !== null &&
      'subagentSessionReady' in output &&
      typeof output.subagentSessionReady === 'boolean'
    ) {
      recordSessionReadiness(event.callId, output.subagentSessionReady);
    }
  };

  const onToolCall = (event: AgentToolCallEvent) => {
    append({
      ...baseFields('assistant'),
      message: {
        role: 'model',
        parts: [
          {
            functionCall: {
              id: event.callId,
              name: event.modelFacingName ?? event.name,
              args: event.modelFacingArgs ?? event.args,
            },
          },
        ],
      },
    });
    if (event.name === ToolNames.AGENT) {
      recordSessionReadiness(event.callId, false);
    }
  };

  const onToolResponsesFinalized = (
    event: AgentToolResponsesFinalizedEvent,
  ) => {
    for (const response of event.responses) {
      append({
        ...baseFields('tool_result'),
        message: { role: 'user', parts: response.responseParts },
        toolCallResult: {
          callId: response.callId,
          ...(sessionReadiness.has(response.callId) &&
          response.responseParts.some(
            (part) => part.functionResponse?.response?.['error'],
          )
            ? { status: 'error' as const }
            : {}),
          ...(response.durationMs !== undefined
            ? { durationMs: response.durationMs }
            : {}),
        },
      });
    }
  };

  const recordUserMessage = (
    text: string,
    externalInputKind?: AgentExternalMessageEvent['kind'],
  ) => {
    if (!text) return;
    append({
      ...baseFields('user'),
      message: { role: 'user', parts: [{ text }] },
      ...(externalInputKind ? { externalInputKind } : {}),
    });
  };

  const recordSystem = (
    subtype: NonNullable<ChatRecord['subtype']>,
    payload: ChatRecord['systemPayload'],
  ) => {
    append({
      ...baseFields('system'),
      subtype,
      systemPayload: payload,
    });
  };

  const onExternalMessage = (event: AgentExternalMessageEvent) => {
    recordUserMessage(event.text, event.kind ?? 'message');
  };

  if (options.bootstrapHistory !== undefined) {
    const payload: AgentBootstrapRecordPayload = {
      kind: 'fork',
      history: structuredClone(options.bootstrapHistory ?? []),
    };
    recordSystem('agent_bootstrap', payload);
  }

  if (options.initialUserPrompt) {
    recordUserMessage(options.initialUserPrompt);
  }

  if (options.launchTaskPrompt) {
    recordSystem('agent_launch_prompt', {
      displayText: options.launchTaskPrompt,
    });
  }

  if (options.retryAttempt !== undefined) {
    recordSystem('agent_retry', { attempt: options.retryAttempt });
  }

  emitter.on(AgentEventType.ROUND_TEXT, onRoundText);
  emitter.on(AgentEventType.STREAM_TEXT, appendStreamText);
  emitter.on(AgentEventType.TOOL_CALL, onToolCall);
  emitter.on(AgentEventType.TOOL_RESULT, onToolResult);
  emitter.on(AgentEventType.TOOL_OUTPUT_UPDATE, onToolOutputUpdate);
  emitter.on(AgentEventType.TOOL_RESPONSES_FINALIZED, onToolResponsesFinalized);
  emitter.on(AgentEventType.EXTERNAL_MESSAGE, onExternalMessage);

  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    emitter.off(AgentEventType.ROUND_TEXT, onRoundText);
    emitter.off(AgentEventType.STREAM_TEXT, appendStreamText);
    emitter.off(AgentEventType.TOOL_CALL, onToolCall);
    emitter.off(
      AgentEventType.TOOL_RESPONSES_FINALIZED,
      onToolResponsesFinalized,
    );
    emitter.off(AgentEventType.EXTERNAL_MESSAGE, onExternalMessage);
    if (streamFlushTimer !== null) {
      clearTimeout(streamFlushTimer);
      streamFlushTimer = null;
    }
    flushStreamText();
    if (pendingLifecycle.size === 0) closeLifecycle();
    else {
      drainTimer = setTimeout(closeLifecycle, TOOL_LIFECYCLE_DRAIN_MS);
      drainTimer.unref();
    }
    if (streamFd !== null) {
      try {
        fs.closeSync(streamFd);
      } catch {
        // Best-effort cleanup; the process will release the descriptor.
        //
        // 日本語
        // 後片付けの失敗は許容します。プロセスの終了時にファイル記述子が解放されます。
      }
      streamFd = null;
    }
    try {
      fs.rmSync(streamPath, { force: true });
    } catch (error) {
      debugLogger.warn(
        `Failed to remove streaming transcript ${streamPath}:`,
        error,
      );
    }
  };

  return { cleanup };
}
