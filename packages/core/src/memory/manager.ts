/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * MemoryManager — the single entry-point for all memory module operations.
 *
 * # Design
 * All background-task state (in-flight promises, per-project extraction queues,
 * per-project dream-scan timestamps, task records) is owned directly by
 * MemoryManager using plain Maps and sets. There are no separate
 * BackgroundTaskRegistry / BackgroundTaskDrainer / BackgroundTaskScheduler
 * helper classes; those abstractions are replaced by straightforward inline
 * state management inside this class.
 *
 * Public API — everything external callers need:
 *   config.getMemoryManager().scheduleExtract(params)
 *   config.getMemoryManager().scheduleDream(params)
 *   config.getMemoryManager().recall(projectRoot, query, options)
 *   config.getMemoryManager().forget(projectRoot, query, options)
 *   config.getMemoryManager().getStatus(projectRoot)
 *   config.getMemoryManager().drain(options?)
 *
 * # Task records
 * Each scheduled operation is tracked as a lightweight MemoryTaskRecord.
 * These are queryable by type and projectRoot for status display.
 *
 * # Injection for tests
 * Production code uses `config.getMemoryManager()`. Tests that need isolation
 * construct `new MemoryManager()` directly.
 *
 * 日本語
 * MemoryManager — メモリモジュールのあらゆる操作の唯一の入口。
 *
 * # 設計
 * バックグラウンドタスクの状態（実行中の Promise、プロジェクトごとの抽出キュー、プロジェクトごとの
 * dream スキャンのタイムスタンプ、タスクレコード）はすべて、MemoryManager が素の Map と Set で直接保持する。
 * BackgroundTaskRegistry / BackgroundTaskDrainer / BackgroundTaskScheduler のような補助クラスは無く、
 * それらの抽象化はこのクラス内の素直なインライン状態管理に置き換えられている。
 *
 * 公開 API — 外部の呼び出し元が必要とするものはすべてここ:
 *   （上記の scheduleExtract / scheduleDream / recall / forget / getStatus / drain）
 *
 * # タスクレコード
 * スケジュールされた各操作は軽量な MemoryTaskRecord として追跡される。
 * 状態表示用に、種類（taskType）と projectRoot で検索できる。
 *
 * # テスト用の注入
 * 本番コードは `config.getMemoryManager()` を使う。分離が必要なテストは `new MemoryManager()` を直接生成する。
 *
 * 【補足】このファイルの役割: 自動メモリ（会話からの知識抽出 extract、記憶の整理統合 dream、
 * スキル自動レビュー skill-review、メタデータ移行 migration）を、メインの会話を止めずに
 * バックグラウンドで実行・直列化・追跡するオーケストレーター。
 * - 実処理は ./extract.ts、./dream.ts、./user-dream.ts、./skillReviewAgentPlanner.ts、./forget.ts、
 *   ./recall.ts、./metadata-migration.ts などに委譲し、ここは「いつ・何を・どの順で走らせるか」を担う。
 * - インスタンスは config/config.ts の Config が保持し、getMemoryManager() で取得される。
 * - 主な呼び出し元: packages/core/src/core/client.ts（ターン終了後の scheduleExtract / scheduleDream /
 *   scheduleSkillReview）、packages/cli/src/acp-integration/session/Session.ts（ACP セッションでの同様の起動）、
 *   packages/core/src/tools/manage-memory.ts（forget）、packages/cli/src/ui/commands/memoryCommand.ts
 *   （scheduleMetadataMigration）。
 * Java でいえば、ExecutorService とタスク台帳を自前で持つサービスクラスに近い（ただしスレッドではなく
 * Promise と Node.js のイベントループで並行実行する）。
 */

import * as fs from 'node:fs/promises';
import { AsyncLocalStorage } from 'node:async_hooks';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Content, Part } from '@google/genai';
import type { Config } from '../config/config.js';
import { Storage } from '../config/storage.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { canonicalToolName, ToolNames } from '../tools/tool-names.js';
import {
  logMemoryDream,
  logMemoryExtract,
  logMemoryMigration,
  MemoryDreamEvent,
  MemoryExtractEvent,
  MemoryMigrationEvent,
} from '../telemetry/index.js';
import {
  getUserAutoMemoryConsolidationLockPath,
  getAutoMemoryRoot,
  getTeamAutoMemoryRoot,
  getUserAutoMemoryRoot,
  isAnyAutoMemPath,
  isTeamAutoMemPath,
  isUserAutoMemPath,
  type ProjectMemoryOwner,
} from './paths.js';
import { getAutoMemoryConsolidationLockPath } from './paths.js';
import { ensureAutoMemoryScaffold } from './store.js';
import { runAutoMemoryExtract } from './extract.js';
import {
  getProjectMemoryQueueKey,
  readProjectMemoryMetadata,
  updateProjectMemoryMetadata,
} from './project-commit.js';
import {
  EXTRACT_CADENCE_MAX_PENDING_ENTRIES,
  EXTRACT_TAIL_ENTRIES,
  getExtractNoopSkipTurns,
} from './extract-cadence.js';
import {
  runManagedAutoMemoryDream,
  type AutoMemoryDreamResult,
} from './dream.js';
import {
  forgetManagedAutoMemoryEntries,
  forgetManagedAutoMemoryMatches,
  selectManagedAutoMemoryForgetCandidates,
  type AutoMemoryForgetMatch,
  type AutoMemoryForgetResult,
  type AutoMemoryForgetSelectionResult,
  type AutoMemoryStorageScope,
} from './forget.js';
import {
  resolveRelevantAutoMemoryPromptForQuery,
  type RelevantAutoMemoryPromptResult,
  type ResolveRelevantAutoMemoryPromptOptions,
} from './recall.js';
import { getManagedAutoMemoryStatus } from './status.js';
import { writeDreamManualRunToMetadata } from './dream.js';
import { buildConsolidationTaskPrompt } from './dreamAgentPlanner.js';
import {
  runSkillReviewByAgent,
  listExistingSkillDirNames,
} from './skillReviewAgentPlanner.js';
import {
  stageSkillDirs,
  acceptPendingSkill,
  rejectPendingSkill,
  type PendingSkill,
} from './pending-skills.js';
import type { AutoMemoryDocumentCache } from './scan.js';
import type { MemoryBodyCoverage } from './search-memory.js';
import {
  runMemoryMetadataMigration,
  getProjectMetadataMigrationRoots,
  scanMemoryMetadataMigrationCandidates,
  type MetadataMigrationScope,
} from './metadata-migration.js';
import {
  completeUserAutoMemoryDream,
  DEFAULT_USER_DREAM_FAILURE_BACKOFF_HOURS,
  DEFAULT_USER_DREAM_MIN_HOURS,
  failUserAutoMemoryDream,
  markUserAutoMemoryDreamRunning,
  readUserAutoMemoryMetadata,
  recordUserAutoMemoryMutation,
  runManagedUserAutoMemoryDream,
} from './user-dream.js';

const debugLogger = createDebugLogger('AUTO_MEMORY_MANAGER');

// ─── Re-export public types consumed by callers ───────────────────────────────
// （呼び出し元が使う公開型の再エクスポート。`export type` は型だけを再公開し、実行時には消える）

export type {
  AutoMemoryForgetResult,
  AutoMemoryForgetMatch,
  AutoMemoryForgetSelectionResult,
};
export type {
  RelevantAutoMemoryPromptResult,
  ResolveRelevantAutoMemoryPromptOptions,
};
export type { ManagedAutoMemoryStatus } from './status.js';

// ─── Task record ──────────────────────────────────────────────────────────────
// （タスクレコード）

// 【補足】タスクの状態。文字列リテラルのユニオン型（Java の enum 相当）。
// pending（待機）→ running（実行中）→ completed / failed / cancelled / skipped（いずれも終端）。
export type MemoryTaskStatus =
  | 'pending'
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'skipped';

// 【補足】バックグラウンドタスク 1 件の台帳エントリ。UI のバックグラウンドタスク表示や
// task-stop ツールからの取消などで参照される。日時は ISO 8601 文字列。
// metadata は種類ごとの付加情報（抽出件数・触ったトピックなど）を入れる自由形式の入れ物。
export interface MemoryTaskRecord {
  id: string;
  taskType: 'extract' | 'dream' | 'skill-review' | 'migration';
  projectRoot: string;
  sessionId?: string;
  status: MemoryTaskStatus;
  createdAt: string;
  updatedAt: string;
  progressText?: string;
  error?: string;
  metadata?: Record<string, unknown>;
}

// ─── Extract params / result ──────────────────────────────────────────────────
// （抽出 extract の引数・結果）

// 【補足】scheduleExtract() の引数。history は会話履歴（@google/genai の Content 配列）全体で、
// 抽出処理はその末尾（前回抽出位置以降）から長期記憶にすべき事実を LLM に抜き出させる。
// "#13004" は抽出頻度（cadence）制御に関する Issue/PR 番号と【推測】。関連フィールドは内部用。
export interface ScheduleExtractParams {
  projectRoot: string;
  projectMemoryOwner?: ProjectMemoryOwner;
  sessionId: string;
  history: Content[];
  now?: Date;
  config?: Config;
  skippedHistory?: Content[];
  /**
   * Internal, #13004 only: raw-history index where `skippedHistory` was cut
   * from the live history (the cursor base at skip time). Carried separately
   * because a later carried settle moves the cadence entry's
   * `lastExtractedLength` forward while the parked slice keeps the base it
   * was cut at, and eviction of the slice from the captured tail is measured
   * from the slice's own base.
   *
   * 日本語
   * 内部用（#13004 専用）: `skippedHistory` がライブ履歴から切り出された位置を示す生の履歴インデックス
   * （スキップ時点のカーソル基準）。別に持つ理由: 後で持ち越し分を確定（settle）すると cadence エントリの
   * `lastExtractedLength` は前に進むが、退避（park）したスライスは切り出した時点の基準を保持したままであり、
   * 取得した末尾からそのスライスを追い出す（eviction）判定はスライス自身の基準から測るため。
   */
  skippedFrom?: number;
  /**
   * Internal, #13004 only: the parked snapshot a spliced `skippedHistory` was
   * cut from. A request that waits in `extractQueued` re-checks this before
   * running, because a concurrent run can consume that snapshot while it
   * waits and replaying the orphaned slice would re-feed turns already
   * extracted. Never set on a parked snapshot itself, so a flush replay is
   * exempt by construction.
   *
   * 日本語
   * 内部用（#13004 専用）: 継ぎ足された（spliced）`skippedHistory` の切り出し元である、退避済みスナップショット。
   * `extractQueued` で待機する要求は実行前にこれを再確認する。待っている間に並行実行がそのスナップショットを
   * 消費することがあり、宙に浮いたスライスを再生すると抽出済みのターンを再び投入してしまうからである。
   * 退避スナップショット自身には決して設定しないので、flush による再生は構造上この確認の対象外となる。
   */
  supplementedFrom?: ScheduleExtractParams;
  /**
   * Whether the turn's prompt stayed below the compaction warning threshold.
   * Cadence skips (#13004) need `true`; near compaction every turn extracts.
   *
   * 日本語
   * そのターンのプロンプトが圧縮（compaction）警告しきい値を下回っていたか。
   * 頻度によるスキップ（#13004）には `true` が必要で、圧縮が近いときは毎ターン抽出する。
   * 【補足】【推測】圧縮で履歴が要約されると元の発言が失われるため、その前に確実に抽出しておく意図。
   */
  belowCompactionWarn?: boolean;
  /**
   * Internal, #13004 flush only: threading the flush deadline into the fork
   * so an abandoned run is cancelled instead of detaching past its boundary.
   * Callers scheduling per-turn extractions never set this.
   *
   * 日本語
   * 内部用（#13004 の flush 専用）: flush の期限をフォーク（extract.ts が起動するフォークエージェント実行）まで伝え、
   * 見捨てられた実行が期限を越えて切り離されたまま走り続けるのではなく、キャンセルされるようにする。
   * ターンごとの抽出をスケジュールする呼び出し元はこれを設定しない。
   */
  abortSignal?: AbortSignal;
  /**
   * Internal, #13004 flush only: this run replays a parked snapshot, whose
   * history can be shorter than the cursor a later run already persisted, so
   * its cursor write must not move that project cursor backwards.
   *
   * 日本語
   * 内部用（#13004 の flush 専用）: この実行は退避済みスナップショットの再生である。その履歴は、
   * 後の実行が既に永続化したカーソルより短いことがあるので、カーソルの書き込みでプロジェクトの
   * カーソルを後退させてはならない。
   */
  flushReplay?: boolean;
}

// 【補足】scheduleSkillReview() の引数。セッション中のツール呼び出し回数 toolCallCount が threshold
// （既定 AUTO_SKILL_THRESHOLD = 20）以上で、かつセッション中にスキルを手で変更していない
// （skillsModified=false）ときに、会話から再利用可能なスキルを抽出するレビューエージェントを走らせる。
export interface ScheduleSkillReviewParams {
  projectRoot: string;
  sessionId: string;
  history: Content[];
  toolCallCount: number;
  skillsModified: boolean;
  now?: Date;
  config?: Config;
  enabled?: boolean;
  threshold?: number;
  maxTurns?: number;
  timeoutMs?: number;
  /** When true, stage created skills for user confirmation instead of
   * leaving them live in the skills root. Sourced from
   * Config.getAutoSkillConfirmEnabled(). */
  // 【訳】true のとき、作成されたスキルをスキルルートに有効なまま置くのではなく、ユーザー確認待ちとして
  // ステージング（一時退避）する。値は Config.getAutoSkillConfirmEnabled() から取る。
  confirmBeforePersist?: boolean;
}

// 【補足】schedule* 系メソッドの戻り値は共通して「scheduled（taskId と完了 Promise 付き）」か
// 「skipped（skippedReason 付き）」のどちらか。promise を await すれば最終的なタスクレコードが得られる。
export interface SkillReviewScheduleResult {
  status: 'scheduled' | 'skipped';
  taskId?: string;
  skippedReason?:
    | 'below_threshold'
    | 'skills_modified_in_session'
    | 'disabled'
    | 'already_running'
    | 'memory_pressure';
  promise?: Promise<MemoryTaskRecord>;
}

// AutoMemoryExtractResult is re-used as the return type
// AutoMemoryExtractResult を戻り値の型として再利用する（ExtractResult という別名で公開）。
export type { AutoMemoryExtractResult as ExtractResult } from './extract.js';

// ─── Dream params / result ────────────────────────────────────────────────────
// （dream の引数・結果）

// 【補足】dream = 蓄積したメモリファイルを LLM エージェントに整理・統合（重複統合、古い情報の更新）させる
// バックグラウンド処理。前回から minHoursBetweenDreams 時間以上経ち、かつ minSessionsBetweenDreams 件以上の
// 別セッションがあったときだけ実行される（既定 24 時間・5 セッション）。
export interface ScheduleDreamParams {
  projectRoot: string;
  sessionId: string;
  config?: Config;
  now?: Date;
  minHoursBetweenDreams?: number;
  minSessionsBetweenDreams?: number;
}

export interface DreamScheduleResult {
  status: 'scheduled' | 'skipped';
  taskId?: string;
  skippedReason?:
    | 'disabled'
    | 'same_session'
    | 'min_hours'
    | 'min_sessions'
    | 'scan_throttled'
    | 'locked'
    | 'running'
    | 'memory_pressure'
    | 'migration_pending';
  promise?: Promise<MemoryTaskRecord>;
}

// 【補足】ユーザーレベル（プロジェクト横断）メモリ用 dream の引数と結果。
export interface ScheduleUserDreamParams {
  projectRoot: string;
  config?: Config;
  now?: Date;
}

export interface UserDreamScheduleResult {
  status: 'scheduled' | 'skipped';
  taskId?: string;
  skippedReason?:
    | 'disabled'
    | 'not_pending'
    | 'min_hours'
    | 'failure_backoff'
    | 'locked'
    | 'running'
    | 'memory_pressure'
    | 'migration_pending';
  promise?: Promise<MemoryTaskRecord>;
}

// 【補足】旧形式のメモリファイルに不足しているメタデータ（frontmatter）を補うメタデータ移行タスクの引数と結果。
export interface ScheduleMetadataMigrationParams {
  projectRoot: string;
  scope: MetadataMigrationScope;
  config: Config;
}

export interface MetadataMigrationScheduleResult {
  status: 'scheduled' | 'skipped';
  taskId?: string;
  skippedReason?:
    | 'disabled'
    | 'complete'
    | 'running'
    | 'memory_pressure'
    | 'cancelled'
    | 'stalled';
  promise?: Promise<MemoryTaskRecord>;
}

/** Function type for scanning session files by mtime. Injected for testing. （セッションファイルを mtime で走査する関数の型。テスト用に差し替え可能。） */
// 【補足】sinceMs 以降に更新された、excludeSessionId 以外のセッション ID 一覧を返す。dream の
// 「前回以降に何セッションあったか」の判定に使う。
export type SessionScannerFn = (
  projectRoot: string,
  sinceMs: number,
  excludeSessionId: string,
) => Promise<string[]>;

// ─── Drain options ────────────────────────────────────────────────────────────
// （drain のオプション。drain = 実行中のバックグラウンドタスクの完了を最大 timeoutMs まで待つこと）

export interface DrainOptions {
  timeoutMs?: number;
}

// ─── Constants ────────────────────────────────────────────────────────────────
// （定数の定義）
// 【補足】*_TASK_TYPE は外部（UI のバックグラウンドタスク一覧等）に見せるタスク種別名。
// AUTO_SKILL_THRESHOLD はスキルレビューを起動するツール呼び出し回数の既定しきい値。

export const EXTRACT_TASK_TYPE = 'managed-auto-memory-extraction' as const;
export const DREAM_TASK_TYPE = 'managed-auto-memory-dream' as const;
export const USER_DREAM_TASK_TYPE = 'managed-user-auto-memory-dream' as const;
export const SKILL_REVIEW_TASK_TYPE = 'managed-skill-extractor' as const;
export const AUTO_SKILL_THRESHOLD = 20;

export const DEFAULT_AUTO_DREAM_MIN_HOURS = 24;
export const DEFAULT_AUTO_DREAM_MIN_SESSIONS = 5;

const DREAM_LOCK_STALE_MS = 60 * 60 * 1000; // 1 hour （1 時間。これより古い dream ロックは放置されたものとみなす）

// Consecutive non-progressing migration runs (committed nothing while legacy
// candidates remain) after which a domain stops being rescheduled for the
// rest of this session: a file the migration agent can never enrich would
// otherwise spawn a forked agent on every user turn, forever. Progress of a
// single file resets the count, so a large corpus draining in
// MAX_FILES_PER_RUN-sized batches never trips the limit.
//
// 日本語
// 進展の無い移行実行（旧形式の候補が残っているのに何もコミットしなかった実行）がこの回数連続したら、
// そのドメインはこのセッションの残りの間は再スケジュールしない。移行エージェントがどうしても補完できない
// ファイルがあると、そうしなければユーザーのターンのたびに永遠にフォークエージェントを起動してしまう。
// 1 ファイルでも進展すればカウントはリセットされるので、大量のファイルを MAX_FILES_PER_RUN 件ずつの
// バッチで消化していく場合にこの上限に達することはない。
const MIGRATION_STALL_LIMIT = 3;
const SESSION_SCAN_INTERVAL_MS = 10 * 60 * 1000; // 10 minutes （10 分。dream 判定用のセッション走査の最短間隔）
// 【補足】実行中のメタデータ移行ドメインの集合（モジュールレベルなので、同一プロセス内の
// すべての MemoryManager インスタンスで共有される）。
const activeMigrationDomains = new Set<string>();

// 【補足】ファイルに書き込むツール名。履歴からメモリファイルへの直接書き込みを検出するのに使う。
const WRITE_TOOL_NAMES = new Set([
  'write_file',
  'edit',
  'replace',
  'create_file',
]);

// ─── Internal helpers ─────────────────────────────────────────────────────────
// （内部ヘルパー）

// 【補足】新しいタスクレコードを pending 状態で作る。id は UUID。
function makeTaskRecord(
  type: MemoryTaskRecord['taskType'],
  projectRoot: string,
  sessionId?: string,
): MemoryTaskRecord {
  const now = new Date().toISOString();
  return {
    id: randomUUID(),
    taskType: type,
    projectRoot,
    sessionId,
    status: 'pending',
    createdAt: now,
    updatedAt: now,
  };
}

// INVARIANT: mutates `record` in place. `resolvePendingSkill`'s concurrency
// safety (concurrent Keep-all/Discard-all each removing only their own entry)
// relies on this — it re-reads `record.metadata.pendingSkills` after its await
// and expects to see writes from sibling calls. A refactor to immutable
// record updates would reintroduce the "all-but-one left behind" race.
//
// 日本語
// 不変条件（INVARIANT）: `record` をその場で（in place）書き換える。`resolvePendingSkill` の並行安全性
// （同時に走る「すべて保持」/「すべて破棄」がそれぞれ自分のエントリだけを取り除く）はこれに依存している —
// await の後で `record.metadata.pendingSkills` を読み直し、兄弟呼び出しによる書き込みが見えることを前提とする。
// レコード更新を不変（immutable）方式にリファクタリングすると、「1 件を除いて取り残される」競合が再発する。
// 【補足】metadata は既存とマージ（浅いマージ）され、updatedAt は常に更新される。
// Partial<Pick<...>> は「指定フィールドだけを任意項目として持つ型」を作る TS のユーティリティ型。
function updateRecord(
  record: MemoryTaskRecord,
  patch: Partial<
    Pick<MemoryTaskRecord, 'status' | 'progressText' | 'error' | 'metadata'>
  >,
): void {
  if (patch.status !== undefined) record.status = patch.status;
  if (patch.progressText !== undefined)
    record.progressText = patch.progressText;
  if (patch.error !== undefined) record.error = patch.error;
  if (patch.metadata !== undefined) {
    record.metadata = { ...(record.metadata ?? {}), ...patch.metadata };
  }
  record.updatedAt = new Date().toISOString();
}

// 【補足】履歴中の関数呼び出し（functionCall）から、実際に呼ばれたツール名と引数を取り出す。
// ツール名は canonicalToolName で正規化する。汎用ラッパーツール ToolNames.TOOL_CALL 経由の呼び出しなら、
// その引数 name / arguments から本当のツール名と引数を取り出す（arguments が JSON 文字列でもパースする）。
function resolvedFunctionCall(part: Part): {
  name?: string;
  args?: Record<string, unknown>;
} {
  let name = part.functionCall?.name
    ? canonicalToolName(part.functionCall.name)
    : undefined;
  let args = part.functionCall?.args as Record<string, unknown> | undefined;
  if (name === ToolNames.TOOL_CALL) {
    const targetName = args?.['name'];
    const targetArgs = args?.['arguments'];
    if (typeof targetName === 'string') {
      name = canonicalToolName(targetName);
      if (
        typeof targetArgs === 'object' &&
        targetArgs !== null &&
        !Array.isArray(targetArgs)
      ) {
        args = targetArgs as Record<string, unknown>;
      } else {
        args = undefined;
        if (typeof targetArgs === 'string') {
          const trimmedArgs = targetArgs.trim();
          if (trimmedArgs.startsWith('{') && trimmedArgs.endsWith('}')) {
            try {
              const parsedArgs: unknown = JSON.parse(trimmedArgs);
              if (
                typeof parsedArgs === 'object' &&
                parsedArgs !== null &&
                !Array.isArray(parsedArgs)
              ) {
                args = parsedArgs as Record<string, unknown>;
              }
            } catch {
              // Invalid JSON cannot describe a memory-writing target.
              // 不正な JSON はメモリへの書き込み先を表しえないので無視する。
            }
          }
        }
      }
    }
  }
  return { name, args };
}

// 【補足】書き込み系ツール呼び出しなら、その対象ファイルパス（file_path / path / target_file のいずれか）を返す。
function memoryWritePath(part: Part): string | undefined {
  const { name, args } = resolvedFunctionCall(part);
  if (name && WRITE_TOOL_NAMES.has(name)) {
    const filePath =
      args?.['file_path'] ?? args?.['path'] ?? args?.['target_file'];
    if (typeof filePath === 'string') return filePath;
  }
  return undefined;
}

// 【補足】履歴の中で、メインのエージェントが既にメモリへ書き込んだかを判定する。
// true なら、そのターンはエージェント自身が記憶済みなので自動抽出をスキップする（二重保存の防止）。
// 判定対象: 成功した manage_memory の remember 呼び出し、またはプロジェクト/ユーザー/チームの
// メモリディレクトリ配下への成功した（または結果の id が無い）直接書き込み。
function historyWritesToMemory(
  history: Content[],
  projectRoot: string,
  owner?: ProjectMemoryOwner,
): boolean {
  const successfulCallIds = successfulFunctionCallIds(history);
  return history.some((msg) =>
    (msg.parts ?? []).some((part) => {
      const { name, args } = resolvedFunctionCall(part);
      if (
        part.functionCall?.id &&
        successfulCallIds.has(part.functionCall.id) &&
        name === ToolNames.MANAGE_MEMORY &&
        // Only `remember` implies a write: runManagedRememberByAgent throws
        // `remember_no_update` when nothing was persisted, whereas `forget`
        // returns `{ removed: 0 }` with no error key when nothing matched.
        // Skipping on a no-op `forget` would suppress extraction of a turn
        // that wrote nothing to memory.
        // 書き込みを意味するのは `remember` だけ: runManagedRememberByAgent は何も永続化しなかったとき
        // `remember_no_update` を投げるが、`forget` は何も一致しなくてもエラーキー無しで `{ removed: 0 }` を返す。
        // 何もしなかった `forget` でスキップすると、メモリに何も書いていないターンの抽出を抑止してしまう。
        args?.['action'] === 'remember'
      ) {
        return true;
      }
      const filePath = memoryWritePath(part);
      if (
        filePath !== undefined &&
        part.functionCall?.id &&
        !successfulCallIds.has(part.functionCall.id)
      ) {
        // A *rejected* direct write — prior-read enforcement, a
        // `permissions.deny` rule on a memory path, EISDIR/ENOSPC — wrote
        // nothing to memory, so it must not suppress this turn's extraction.
        // Same invariant as the `manage_memory` arm above. The gate is
        // absence-of-failure rather than require-success: a call with no `id`
        // has no response to check, and those keep the prior behaviour.
        // 「拒否された」直接書き込み — 事前読み取りの強制、メモリパスに対する `permissions.deny` ルール、
        // EISDIR/ENOSPC など — はメモリに何も書いていないので、このターンの抽出を抑止してはならない。
        // 上の `manage_memory` の分岐と同じ不変条件。判定は「成功を要求」ではなく「失敗が無いこと」:
        // `id` の無い呼び出しには確認すべき応答が無いので、従来どおりの挙動を保つ。
        return false;
      }
      return (
        filePath !== undefined &&
        (isAnyAutoMemPath(filePath, projectRoot, owner) ||
          isTeamAutoMemPath(filePath, projectRoot))
      );
    }),
  );
}

// 【補足】履歴中の関数応答（functionResponse）のうち、response に error キーが無いものの呼び出し id 集合。
// functionCall.id と functionResponse.id が対応しているので、これで「成功した呼び出し」を判定できる。
function successfulFunctionCallIds(history: Content[]): Set<string> {
  const ids = new Set<string>();
  for (const message of history) {
    for (const part of message.parts ?? []) {
      const response = part.functionResponse as
        | { id?: string; response?: Record<string, unknown> }
        | undefined;
      if (
        response?.id &&
        response.response &&
        !('error' in response.response)
      ) {
        ids.add(response.id);
      }
    }
  }
  return ids;
}

// 【補足】最新のユーザー発言（テキストを含み、関数応答を含まない user メッセージ）より後の履歴を返す。
// つまり「直近のターンでモデルが行ったこと」。該当が無ければ undefined。
function latestTurnHistory(history: Content[]): Content[] | undefined {
  const queryIndex = history.findLastIndex(
    (message) =>
      message.role === 'user' &&
      (message.parts ?? []).some(
        (part) => typeof part.text === 'string' && part.text.trim().length > 0,
      ) &&
      !(message.parts ?? []).some((part) => part.functionResponse),
  );
  return queryIndex < 0 ? undefined : history.slice(queryIndex + 1);
}

// 【補足】直近のターンで、ユーザーレベルのメモリディレクトリへ成功した直接書き込みがあったか。
function latestHistoryWritesToUserMemory(history: Content[]): boolean {
  const recentHistory = latestTurnHistory(history);
  if (!recentHistory) return false;
  const successfulCallIds = successfulFunctionCallIds(recentHistory);

  return recentHistory.some((message) =>
    (message.parts ?? []).some((part) => {
      if (
        !part.functionCall?.id ||
        !successfulCallIds.has(part.functionCall.id)
      ) {
        return false;
      }
      const filePath = memoryWritePath(part);
      return typeof filePath === 'string' && isUserAutoMemPath(filePath);
    }),
  );
}

// 【補足】シグナル 0 を送ってプロセスの生存確認をする Node.js/Unix の定番手法（実際には何も送らない）。
// 例外（ESRCH 等）が出れば存在しないとみなす。ロックファイルの持ち主が生きているかの判定に使う。
function isProcessRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// 【補足】前回 dream からの経過時間（時間単位）。未実行・日時が不正なら null。
function hoursSince(lastDreamAt: string | undefined, now: Date): number | null {
  if (!lastDreamAt) return null;
  const timestamp = Date.parse(lastDreamAt);
  if (Number.isNaN(timestamp)) return null;
  return (now.getTime() - timestamp) / (1000 * 60 * 60);
}

const SESSION_FILE_PATTERN = /^[0-9a-fA-F-]{32,36}\.jsonl$/;

// 【補足】SessionScannerFn の本番実装。プロジェクトの chats ディレクトリにある
// "<セッションID(UUID)>.jsonl" ファイルのうち、sinceMs より後に更新されたものの ID を返す。
// Promise.all で stat を並列実行している（Java の CompletableFuture.allOf に近い）。
async function defaultSessionScanner(
  projectRoot: string,
  sinceMs: number,
  excludeSessionId: string,
): Promise<string[]> {
  const chatsDir = path.join(new Storage(projectRoot).getProjectDir(), 'chats');
  let names: string[];
  try {
    names = await fs.readdir(chatsDir);
  } catch {
    return [];
  }
  const results: string[] = [];
  await Promise.all(
    names.map(async (name) => {
      if (!SESSION_FILE_PATTERN.test(name)) return;
      const sessionId = name.slice(0, -'.jsonl'.length);
      if (sessionId === excludeSessionId) return;
      try {
        const stats = await fs.stat(path.join(chatsDir, name));
        if (stats.mtimeMs > sinceMs) results.push(sessionId);
      } catch {
        // skip unreadable files
        // 読めないファイルは飛ばす
      }
    }),
  );
  return results;
}

// 【補足】dream のロックファイル（中身は保持プロセスの PID）が「有効な」状態で存在するかを判定する。
// - ファイルが無い → false
// - 1 時間以内かつ保持 PID のプロセスが生きている → true（他の dream が実行中）
// - それ以外（古い、PID 不明、プロセスが死んでいる）→ 放置されたロックとみなして削除し false
// これにより、クラッシュしたプロセスのロックで dream が永久に止まるのを防ぐ。
async function dreamLockExistsAt(lockPath: string): Promise<boolean> {
  let mtimeMs: number;
  let holderPid: number | undefined;
  try {
    const [stats, content] = await Promise.all([
      fs.stat(lockPath),
      fs.readFile(lockPath, 'utf-8').catch(() => ''),
    ]);
    mtimeMs = stats.mtimeMs;
    const parsed = parseInt(content.trim(), 10);
    holderPid = Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
  } catch {
    return false; // ENOENT — no lock （ENOENT — ロック無し）
  }
  const ageMs = Date.now() - mtimeMs;
  if (ageMs <= DREAM_LOCK_STALE_MS) {
    if (holderPid !== undefined && isProcessRunning(holderPid)) return true;
    await fs.rm(lockPath, { force: true });
    return false;
  }
  await fs.rm(lockPath, { force: true });
  return false;
}

// 【補足】ロック取得は flag 'wx'（排他的作成: 既に存在すれば EEXIST で失敗）で PID を書き込む。
// ファイルシステムの原子的な作成を使った簡易プロセス間ロック。解放はファイル削除。
// ユーザー dream 用は別のロックパス（getUserAutoMemoryConsolidationLockPath）を使う。
async function acquireDreamLock(lockPath: string): Promise<void> {
  await fs.writeFile(lockPath, String(process.pid), { flag: 'wx' });
}

async function releaseDreamLock(lockPath: string): Promise<void> {
  await fs.rm(lockPath, { force: true });
}

async function acquireUserDreamLock(): Promise<void> {
  await fs.writeFile(
    getUserAutoMemoryConsolidationLockPath(),
    String(process.pid),
    { flag: 'wx' },
  );
}

async function releaseUserDreamLock(): Promise<void> {
  await fs.rm(getUserAutoMemoryConsolidationLockPath(), { force: true });
}

// ─── MemoryManager ────────────────────────────────────────────────────────────
// （MemoryManager クラス本体）

/**
 * MemoryManager owns all runtime state for the memory subsystem and exposes a
 * clean, stable API. It is created once per Config instance and returned by
 * `config.getMemoryManager()`. Tests pass a fresh `new MemoryManager()`.
 *
 * 日本語
 * MemoryManager はメモリサブシステムの実行時状態をすべて保持し、整理された安定 API を公開する。
 * Config インスタンスごとに 1 つ生成され、`config.getMemoryManager()` が返す。
 * テストでは新しい `new MemoryManager()` を渡す。
 */
export class MemoryManager {
  // ── Task records ────────────────────────────────────────────────────────────
  // （タスクレコード: タスク ID → レコード）
  private readonly tasks = new Map<string, MemoryTaskRecord>();
  // ── Subscribers (useSyncExternalStore / custom listeners) ────────────────
  // Subscribers without a taskType filter receive every notify; those
  // with a filter receive only notifies whose changed record matches
  // (extract OR dream). Filtered subscribers exist so high-frequency
  // consumers (e.g. the bg-tasks UI hook, which only cares about
  // dream) can skip the per-extract O(n) work that would otherwise
  // run on every UserQuery.
  //
  // 日本語
  // （購読者: React の useSyncExternalStore / 独自リスナー）
  // taskType フィルタ無しの購読者はすべての通知を受け取り、フィルタ付きの購読者は変更されたレコードが
  // 一致する通知（extract または dream）だけを受け取る。フィルタ付き購読者があるのは、高頻度の利用者
  // （例: dream だけに関心がある bg-tasks UI フック）が、UserQuery ごとに走ってしまう抽出単位の
  // O(n) 処理を省けるようにするため。
  private readonly subscribers = new Set<() => void>();
  private readonly subscribersByType = new Map<
    MemoryTaskRecord['taskType'],
    Set<() => void>
  >();
  // ── In-flight promises (for drain) ──────────────────────────────────────────
  // （実行中の Promise。drain で完了を待つために保持する。キーはタスク ID）
  private readonly inFlight = new Map<string, Promise<unknown>>();

  // ── Extract scheduling state ─────────────────────────────────────────────────
  // （抽出のスケジューリング状態）
  // 【補足】activeExtracts / extractQueued は static（クラス共有）なので、同一プロセス内の複数の
  // MemoryManager（複数 Config / セッション）をまたいで、同じキュー（プロジェクトのメモリルート）への
  // 抽出を 1 本に直列化する。owner でどのインスタンスのタスクかを区別する。
  // extractQueued は「実行中の抽出が終わった後に走らせる待機要求」（キュー → セッション ID → 要求）。
  private static readonly activeExtracts = new Map<
    string,
    { taskId: string; owner: MemoryManager }
  >();
  private static readonly extractQueued = new Map<
    string,
    Map<
      string,
      { taskId: string; owner: MemoryManager; run: () => Promise<unknown> }
    >
  >();
  // #13004 cadence, per session and in memory only. A session switch drops
  // both ids' entries (discardExtractCadence), so /clear, /resume and /branch
  // never inherit another session's skips.
  // #13004 の抽出頻度（cadence）状態。セッションごと・メモリ上のみ。セッション切り替えでは両方の ID の
  // エントリを捨てる（discardExtractCadence）ので、/clear・/resume・/branch が他セッションのスキップを
  // 引き継ぐことはない。
  // 【補足】キーはセッション ID。armed=抽出が「武装」済み（次のターンをスキップ可能）か、skips=連続スキップ数、
  // lastExtractedLength=前回抽出済みの履歴長、pending=スキップして退避したスナップショット（後で flush する）。
  private readonly extractCadence = new Map<
    string,
    {
      projectRoot: string;
      armed: boolean;
      skips: number;
      lastExtractedLength: number;
      /**
       * Sequence of the last run that consumed its history and settled the
       * entry. Compared against a parked snapshot's sequence, not its
       * length: lengths from different index spaces (a compaction between
       * schedule and settle) prove nothing, order does (#13004).
       *
       * 日本語
       * 履歴を消費してエントリを確定（settle）した最後の実行のシーケンス番号。退避スナップショットとは
       * 長さではなくシーケンスで比較する: 異なるインデックス空間の長さ（スケジュールと確定の間に圧縮が
       * 挟まった場合）は何も証明しないが、順序は証明する（#13004）。
       */
      lastSettledSeq?: number;
      pending?: ScheduleExtractParams;
    }
  >();
  // #13004 ordering stamps, in memory only. Every accepted run and every
  // parked skip snapshot carries a per-manager monotonic sequence, so
  // recordCadenceOutcome and the flush can tell which came first without
  // comparing history lengths across a compaction.
  // #13004 の順序スタンプ（メモリ上のみ）。受け付けたすべての実行と退避したスキップスナップショットに、
  // マネージャー単位で単調増加するシーケンス番号を付ける。これで recordCadenceOutcome と flush は、
  // 圧縮をまたいで履歴長を比較しなくても、どちらが先かを判別できる。
  // 【補足】WeakMap はキー（params オブジェクト）が他から参照されなくなると自動で GC されるため、
  // 古い params の番号が溜まり続けない（Java の WeakHashMap に相当）。
  private extractParamSeq = new WeakMap<ScheduleExtractParams, number>();
  private nextExtractSeq = 0;
  private stampExtractSeq<T extends ScheduleExtractParams>(params: T): T {
    if (!this.extractParamSeq.has(params)) {
      this.extractParamSeq.set(params, ++this.nextExtractSeq);
    }
    return params;
  }
  private seqOfExtractParams(
    params: ScheduleExtractParams | undefined,
  ): number {
    return (params && this.extractParamSeq.get(params)) ?? 0;
  }
  /** Clone preserving the sequence: the flush replays the parked snapshot. （シーケンス番号を引き継いだまま複製する: flush は退避スナップショットを再生するため。） */
  private cloneExtractParams(
    params: ScheduleExtractParams,
    extra: Partial<ScheduleExtractParams>,
  ): ScheduleExtractParams {
    const clone = { ...params, ...extra };
    const seq = this.extractParamSeq.get(params);
    if (seq !== undefined) this.extractParamSeq.set(clone, seq);
    return clone;
  }
  // Bumped by every cadence discard. An extraction that was in flight, or a
  // trailing request already queued, when the discard lands drops its outcome:
  // the discarded id can come back (/resume, or a failed resume restoring the
  // old id), and must not be re-armed by a run the switch already left.
  // Dropping an outcome only costs one arm. The epoch is captured where the
  // request is queued, not where it starts, or a bump landing while it waits
  // would be invisible to it.
  //
  // 日本語
  // cadence の破棄のたびに増やす。破棄が起きた時点で実行中だった抽出、または既にキューに入っていた後続要求は、
  // その結果を捨てる: 破棄された ID は戻ってくることがあり（/resume、または再開失敗で古い ID が復元される）、
  // 切り替えによって既に置き去りにされた実行によって再武装（re-arm）されてはならないからである。
  // 結果を捨てるコストは再武装 1 回分だけ。エポックは要求の開始時ではなくキュー投入時に取得する。
  // そうしないと、待機中に起きた増加がその要求から見えなくなる。
  private cadenceDiscardEpoch = 0;
  // One shared flush run per session and snapshot (#13004), so overlapping
  // boundaries over the same pending turns wait for one extraction instead of
  // each passing on an entry the first one is already flushing, while a skip
  // that lands behind a parked run gets its own run rather than the older
  // one's answer. Each caller still applies its own timeout.
  // セッションとスナップショットごとに共有の flush 実行を 1 本だけ持つ（#13004）。これにより、同じ保留ターンに
  // 重なる複数の境界（boundary）は、最初の 1 本が既に flush 中のエントリを各自が素通りするのではなく、
  // 1 回の抽出を待つ。一方、退避済みの実行より後に来たスキップは、古い実行の結果ではなく自分専用の実行を得る。
  // 各呼び出し元はそれぞれ自分のタイムアウトを適用する。
  private readonly extractFlushRuns = new Map<
    string,
    { pending: ScheduleExtractParams; run: Promise<boolean> }
  >();

  // ── Skill-review in-flight dedup ─────────────────────────────────────────────
  // （スキルレビューの実行中重複排除: プロジェクト → 実行中タスク ID）
  private readonly skillReviewInFlightByProject = new Map<string, string>();

  // ── Dream scheduling state ───────────────────────────────────────────────────
  // （dream のスケジューリング状態: 実行中のキー → タスク ID、最後にセッション走査した時刻）
  private readonly dreamInFlightByKey = new Map<string, string>();
  private readonly dreamLastSessionScanAt = new Map<string, number>();
  // AbortControllers for in-flight dream tasks, keyed by record id.
  // cancelTask() looks up the controller, aborts it (the abort signal
  // propagates into runForkedAgent), and marks the record cancelled.
  // The runDream finally block clears the entry on settle.
  //
  // 日本語
  // 実行中の dream タスクの AbortController（レコード ID がキー）。cancelTask() がコントローラを探して
  // abort し（中断シグナルは runForkedAgent まで伝播する）、レコードを cancelled にする。
  // 完了時に runDream の finally ブロックがエントリを消す。
  // 【補足】migration* の 3 つの Map はメタデータ移行用の同様の状態（実行中・停滞回数・中断用コントローラ）。
  private readonly dreamAbortControllers = new Map<string, AbortController>();
  private readonly migrationInFlightByDomain = new Map<string, string>();
  private readonly migrationStallCountByDomain = new Map<string, number>();
  private readonly migrationAbortControllers = new Map<
    string,
    AbortController
  >();
  // Set to true when releaseDreamLock() throws (e.g., Windows EPERM,
  // ENOENT race, disk full). The lock file is then left on disk and
  // dreamLockExists() sees a fresh-mtime lock owned by a still-alive
  // PID (us!), suppressing every subsequent scheduleDream() call as
  // `{status: 'skipped', skippedReason: 'locked'}` — invisible to the
  // user once the surfacing UI just shows "Lock release failed" without
  // re-firing. Setting this flag tells the next scheduleDream() to
  // force-clean the leaked lock file before the existence check, so
  // scheduling resumes within the same session instead of waiting for
  // next session start's staleness sweep.
  //
  // 日本語
  // releaseDreamLock() が例外を投げたとき（例: Windows の EPERM、ENOENT の競合、ディスクフル）に true にする。
  // その場合ロックファイルはディスクに残り、dreamLockExists() は mtime が新しく、まだ生きている PID（自分自身！）が
  // 持つロックとみなすので、以降の scheduleDream() 呼び出しはすべて
  // `{status: 'skipped', skippedReason: 'locked'}` として抑止される — UI は "Lock release failed" を
  // 表示するだけで再実行しないので、ユーザーからは見えない。このフラグがあると、次の scheduleDream() は
  // 存在確認の前に漏れたロックファイルを強制的に掃除するので、次回セッション開始時の古いロック掃除を待たずに
  // 同じセッション内でスケジューリングが再開する。
  private dreamLockReleaseFailed = false;
  private userDreamLockReleaseFailed = false;
  private readonly sessionScanner: SessionScannerFn;
  // 【補足】以下は recall（関連メモリの想起）と search_memory ツール用の状態:
  // - bodyPresentVersionsInHistory / bodyCoverageInHistory: どのメモリ本文（のどのバージョン・範囲）が
  //   既に会話履歴に入っているか。重複注入の回避や、履歴中の本文が古い版か（recall.ts の
  //   hasStaleBodyInHistory）の判定に使う
  // - exhaustedBodyRefsInCurrentTurn / searchMemoryRequestsInCurrentTurn: 現在のターン内での重複要求の抑止
  // - recallDocumentCache: メモリ文書の走査結果のキャッシュ
  private readonly bodyPresentVersionsInHistory = new Map<string, number>();
  private readonly bodyCoverageInHistory = new Map<
    string,
    MemoryBodyCoverage
  >();
  private readonly exhaustedBodyRefsInCurrentTurn = new Set<string>();
  private readonly searchMemoryRequestsInCurrentTurn = new Set<string>();
  private readonly recallDocumentCache: AutoMemoryDocumentCache = new Map();

  // 【補足】sessionScanner はテストで差し替えられるよう引数で受け取る（デフォルト引数で本番実装）。
  constructor(sessionScanner: SessionScannerFn = defaultSessionScanner) {
    this.sessionScanner = sessionScanner;
  }
  // ─── Subscribe ───────────────────────────────────────────────────────────────────
  // （購読: サブスクライブ）

  /**
   * Register a listener that is called whenever any task record changes.
   * Compatible with React’s `useSyncExternalStore`.
   * Returns an unsubscribe function.
   *
   * Pass `{ taskType: 'dream' }` (or `'extract'`) to receive only
   * notifies whose changed record matches that type. Filtered
   * subscribers skip the wakeup entirely for unrelated transitions —
   * the dream-only UI hook uses this to avoid doing O(n) signature
   * work on every per-UserQuery extract notify.
   *
   * 日本語
   * いずれかのタスクレコードが変化するたびに呼ばれるリスナーを登録する。
   * React の `useSyncExternalStore` と互換。購読解除用の関数を返す。
   *
   * `{ taskType: 'dream' }`（または `'extract'`）を渡すと、変更されたレコードがその種類に一致する
   * 通知だけを受け取る。フィルタ付き購読者は無関係な遷移では起こされない —
   * dream 専用の UI フックはこれを使い、UserQuery ごとの抽出通知のたびに O(n) の署名計算をするのを避けている。
   */
  subscribe(
    listener: () => void,
    opts?: { taskType?: MemoryTaskRecord['taskType'] },
  ): () => void {
    if (opts?.taskType) {
      const type = opts.taskType;
      let set = this.subscribersByType.get(type);
      if (!set) {
        set = new Set();
        this.subscribersByType.set(type, set);
      }
      set.add(listener);
      return () => {
        set!.delete(listener);
        // Drop the Map entry when the per-type bucket is empty so the
        // long-lived MemoryManager doesn't accumulate empty Sets across
        // repeated subscribe/unsubscribe cycles (e.g. React mount /
        // unmount in the bg-tasks UI hook).
        // 種類別のバケットが空になったら Map のエントリを削除する。長寿命の MemoryManager が、
        // 購読・解除の繰り返し（例: bg-tasks UI フックでの React のマウント/アンマウント）で
        // 空の Set を溜め込まないようにするため。
        if (set!.size === 0) this.subscribersByType.delete(type);
      };
    }
    this.subscribers.add(listener);
    return () => this.subscribers.delete(listener);
  }

  /**
   * Notify subscribers. Pass the changed task's type so type-filtered
   * subscribers can be reached too; the unfiltered subscriber set
   * always receives the wakeup either way.
   *
   * 日本語
   * 購読者に通知する。変化したタスクの種類を渡すと、種類フィルタ付きの購読者にも届く。
   * フィルタ無しの購読者集合はどちらの場合も必ず通知を受け取る。
   */
  private notify(taskType?: MemoryTaskRecord['taskType']): void {
    for (const fn of this.subscribers) fn();
    if (taskType) {
      const typed = this.subscribersByType.get(taskType);
      if (typed) for (const fn of typed) fn();
    }
  }

  /** Update a record and notify subscribers. （レコードを更新し、購読者に通知する。） */
  private update(
    record: MemoryTaskRecord,
    patch: Partial<
      Pick<MemoryTaskRecord, 'status' | 'progressText' | 'error' | 'metadata'>
    >,
  ): void {
    updateRecord(record, patch);
    this.notify(record.taskType);
  }

  /**
   * Register a brand-new record in the task map and notify once.
   * Use this for records that start in 'pending' and need no immediate patch.
   *
   * 日本語
   * 新規レコードをタスク Map に登録し、1 回だけ通知する。
   * 'pending' で始まり、すぐに変更を加える必要の無いレコードに使う。
   */
  private store(record: MemoryTaskRecord): void {
    this.tasks.set(record.id, record);
    this.notify(record.taskType);
  }

  /**
   * Register a brand-new record AND apply an initial status patch in a single
   * notify. Avoids the double-render that separate store()+update() causes.
   *
   * 日本語
   * 新規レコードの登録と初期状態の変更適用を、1 回の通知でまとめて行う。
   * store() と update() を別々に呼ぶと生じる二重レンダリング（UI の再描画 2 回）を避ける。
   */
  private storeWith(
    record: MemoryTaskRecord,
    patch: Partial<
      Pick<MemoryTaskRecord, 'status' | 'progressText' | 'error' | 'metadata'>
    >,
  ): void {
    updateRecord(record, patch);
    this.tasks.set(record.id, record);
    this.notify(record.taskType);
  }
  // ─── Task record query ────────────────────────────────────────────────────────
  // （タスクレコードの照会）

  /** Return task records filtered by type and optionally by projectRoot. （種類で、任意で projectRoot でも絞り込んだタスクレコードを返す。） */
  // 【補足】updatedAt（ISO 8601 文字列なので辞書順 = 時刻順）の新しい順に並べる。
  listTasksByType(
    taskType: MemoryTaskRecord['taskType'],
    projectRoot?: string,
  ): MemoryTaskRecord[] {
    return [...this.tasks.values()]
      .filter(
        (t) =>
          t.taskType === taskType &&
          (!projectRoot || t.projectRoot === projectRoot),
      )
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  // ─── Drain ────────────────────────────────────────────────────────────────────
  // （ドレイン: 実行中タスクの完了待ち）

  /** Wait for all in-flight tasks to settle, with optional timeout. （実行中のすべてのタスクが決着するのを待つ。タイムアウト指定可。） */
  // 【補足】Promise.allSettled は成功・失敗を問わず全完了を待つ。timeoutMs があれば setTimeout との
  // Promise.race で先に終わった方を採用し、全完了なら true、タイムアウトなら false を返す。
  // 呼び出し時点の inFlight のスナップショットだけを待つ（待機中に追加されたタスクは対象外）。
  async drain(options: DrainOptions = {}): Promise<boolean> {
    const promises = [...this.inFlight.values()];
    if (promises.length === 0) return true;
    const waitAll = Promise.allSettled(promises).then(() => true);
    if (!options.timeoutMs || options.timeoutMs <= 0) return waitAll;
    return Promise.race<boolean>([
      waitAll,
      new Promise<boolean>((resolve) =>
        setTimeout(() => resolve(false), options.timeoutMs),
      ),
    ]);
  }

  // 【補足】Promise を inFlight に登録し、成功・失敗どちらで決着しても自動で外す（drain の対象にする）。
  // `void promise.then(...)` の void は「戻り値の Promise を意図的に待たない」ことを示す慣用表現。
  private track<T>(taskId: string, promise: Promise<T>): Promise<T> {
    this.inFlight.set(taskId, promise);
    void promise.then(
      () => this.inFlight.delete(taskId),
      () => this.inFlight.delete(taskId),
    );
    return promise;
  }

  // 【補足】メタデータ移行タスクをスケジュールする（呼び出し元: packages/cli/src/ui/commands/memoryCommand.ts 等）。
  // 手順:
  // 1. 構造化リコール無効 → disabled、メモリ逼迫 → memory_pressure でスキップ
  // 2. スコープ（project/user/team）から対象ルートとドメインキー "<scope>:<root>" を決める
  // 3. 同じドメインが実行中なら running、構造化モードで停滞履歴が無ければ complete、
  //    停滞回数が上限以上なら stalled でスキップ
  // 4. 中断用コントローラを登録してから旧形式の候補ファイルを走査（無ければ complete）
  // 5. タスクレコードを running で登録し、runMetadataMigration() をバックグラウンドで開始
  async scheduleMetadataMigration(
    params: ScheduleMetadataMigrationParams,
  ): Promise<MetadataMigrationScheduleResult> {
    // The migration's only consumer is the structured recall protocol, so an
    // opted-out corpus must not pay for forked agents that enrich metadata
    // nothing will ever read. Checked before the pressure probe so a disabled
    // feature reports why it is off rather than an incidental skip reason.
    //
    // 日本語
    // 移行の唯一の利用者は構造化リコール（structured recall）プロトコルなので、これを無効にしている
    // メモリ群が、誰も読まないメタデータを補うためのフォークエージェントのコストを払ってはならない。
    // メモリ逼迫の確認より先に判定するのは、無効化された機能が、偶発的なスキップ理由ではなく
    // 「無効だから」という理由を報告するようにするため。
    if (!params.config.getStructuredMemoryRecallEnabled()) {
      return { status: 'skipped', skippedReason: 'disabled' };
    }
    if (this.isUnderMemoryPressure(params.config)) {
      return { status: 'skipped', skippedReason: 'memory_pressure' };
    }
    const owner = params.config.getProjectMemoryOwner?.();
    const root =
      params.scope === 'project'
        ? getAutoMemoryRoot(params.projectRoot, owner)
        : params.scope === 'user'
          ? getUserAutoMemoryRoot()
          : getTeamAutoMemoryRoot(params.projectRoot);
    const roots =
      params.scope === 'project'
        ? getProjectMetadataMigrationRoots(
            params.projectRoot,
            params.config.isTrustedFolder(),
            owner,
          )
        : [root];
    const domain = `${params.scope}:${root}`;
    const stalledAttempts = this.migrationStallCountByDomain.get(domain) ?? 0;
    const existingId = this.migrationInFlightByDomain.get(domain);
    if (existingId || activeMigrationDomains.has(domain)) {
      return {
        status: 'skipped',
        skippedReason: 'running',
        ...(existingId ? { taskId: existingId } : {}),
      };
    }
    if (
      params.scope !== 'team' &&
      params.config.getMemoryRecallMode() === 'structured' &&
      stalledAttempts === 0
    ) {
      return { status: 'skipped', skippedReason: 'complete' };
    }
    if (stalledAttempts >= MIGRATION_STALL_LIMIT) {
      return { status: 'skipped', skippedReason: 'stalled' };
    }
    // Register the abort controller (under a reserved id) together with the
    // domain reservation, BEFORE the candidate scan: the scan reads every
    // memory file in the corpus and must be covered by cancelMigrations() /
    // requestShutdown(), or a forked migration agent can still be spawned
    // after shutdown was requested. The scan is also tracked so drain()
    // covers it; the controller is re-keyed to the record id once the
    // record exists.
    //
    // 日本語
    // 候補の走査より「前」に、ドメインの予約と一緒に中断コントローラを（予約用 ID で）登録する: 走査は
    // メモリ群のすべてのファイルを読むので、cancelMigrations() / requestShutdown() の対象にしておかないと、
    // シャットダウン要求後にもフォークされた移行エージェントが起動されうる。走査は drain() の対象にも
    // なるよう追跡し、レコードが作られたらコントローラのキーをレコード ID に付け替える。
    const scanTaskId = `migration-scan:${domain}`;
    const abortController = new AbortController();
    this.migrationAbortControllers.set(scanTaskId, abortController);
    activeMigrationDomains.add(domain);
    let candidatesFound: boolean;
    try {
      candidatesFound = await this.track(
        scanTaskId,
        Promise.all(
          roots.map((candidateRoot) =>
            scanMemoryMetadataMigrationCandidates(
              candidateRoot,
              params.scope,
              abortController.signal,
              owner,
            ),
          ),
        ).then((scans) => scans.some((candidates) => candidates.length > 0)),
      );
    } catch (error) {
      activeMigrationDomains.delete(domain);
      this.migrationAbortControllers.delete(scanTaskId);
      if (abortController.signal.aborted) {
        return { status: 'skipped', skippedReason: 'cancelled' };
      }
      throw error;
    }
    this.migrationAbortControllers.delete(scanTaskId);
    if (abortController.signal.aborted) {
      activeMigrationDomains.delete(domain);
      return { status: 'skipped', skippedReason: 'cancelled' };
    }
    if (!candidatesFound && stalledAttempts === 0) {
      activeMigrationDomains.delete(domain);
      return { status: 'skipped', skippedReason: 'complete' };
    }
    const record = makeTaskRecord('migration', params.projectRoot);
    this.migrationAbortControllers.set(record.id, abortController);
    this.migrationInFlightByDomain.set(domain, record.id);
    this.storeWith(record, {
      status: 'running',
      progressText: `Migrating ${params.scope} memory metadata.`,
      metadata: { scope: params.scope },
    });
    const promise = this.track(
      record.id,
      this.runMetadataMigration(
        record,
        domain,
        roots,
        params,
        abortController.signal,
        owner,
      ),
    );
    return { status: 'scheduled', taskId: record.id, promise };
  }

  // 【補足】メタデータ移行の本体。runMemoryMetadataMigration（./metadata-migration.ts）を実行し、結果で
  // タスクレコードを更新してテレメトリ（logMemoryMigration）を送る。
  // - 中断（cancel）時は cancelled としてログだけ出して返す
  // - インデックス再構築失敗、または「1 件もコミットできず旧形式ファイルが残る」なら停滞回数を +1、
  //   進展があればリセット。停滞回数が MIGRATION_STALL_LIMIT に達したら failed（このセッションでは諦める）
  // - finally で実行中フラグ類を必ず解除する
  private async runMetadataMigration(
    record: MemoryTaskRecord,
    domain: string,
    roots: readonly string[],
    params: ScheduleMetadataMigrationParams,
    abortSignal: AbortSignal,
    owner?: ProjectMemoryOwner,
  ): Promise<MemoryTaskRecord> {
    const startedAt = Date.now();
    try {
      const result = await runMemoryMetadataMigration({
        config: params.config,
        projectRoot: params.projectRoot,
        projectMemoryOwner: owner,
        roots,
        scope: params.scope,
        abortSignal,
      });
      if (abortSignal.aborted || record.status === 'cancelled') {
        logMemoryMigration(
          params.config,
          new MemoryMigrationEvent({
            scope: params.scope,
            status: 'cancelled',
            files_scanned: result.filesScanned,
            legacy_files: result.legacyFiles,
            remaining_legacy_files: result.remainingLegacyFiles,
            batch_files: result.attempted,
            committed: result.committed,
            conflicts: result.conflicts,
            failed: result.failed,
            agent_duration_ms: result.agentDurationMs,
            input_tokens: result.inputTokens,
            output_tokens: result.outputTokens,
            total_tokens: result.totalTokens,
            duration_ms: Date.now() - startedAt,
          }),
        );
        return record;
      }
      const indexRebuildFailed = result.indexRebuildError !== undefined;
      if (
        indexRebuildFailed ||
        (result.committed === 0 && result.remainingLegacyFiles > 0)
      ) {
        this.migrationStallCountByDomain.set(
          domain,
          (this.migrationStallCountByDomain.get(domain) ?? 0) + 1,
        );
      } else {
        this.migrationStallCountByDomain.delete(domain);
      }
      const stalled =
        (this.migrationStallCountByDomain.get(domain) ?? 0) >=
        MIGRATION_STALL_LIMIT;
      const failed = stalled || indexRebuildFailed;
      this.update(record, {
        status: failed ? 'failed' : 'completed',
        ...(failed
          ? {
              error:
                result.indexRebuildError ??
                `Migration stalled: ${result.remainingLegacyFiles} legacy file(s) could not be migrated in ${MIGRATION_STALL_LIMIT} consecutive runs; giving up for this session.`,
            }
          : {}),
        progressText: `Migrated ${result.committed} memory file(s).`,
        metadata: { scope: params.scope, ...result },
      });
      logMemoryMigration(
        params.config,
        new MemoryMigrationEvent({
          scope: params.scope,
          status: failed ? 'failed' : 'completed',
          failure_reason:
            result.indexRebuildError ?? (stalled ? 'stalled' : undefined),
          files_scanned: result.filesScanned,
          legacy_files: result.legacyFiles,
          remaining_legacy_files: result.remainingLegacyFiles,
          batch_files: result.attempted,
          committed: result.committed,
          conflicts: result.conflicts,
          failed: result.failed,
          agent_duration_ms: result.agentDurationMs,
          input_tokens: result.inputTokens,
          output_tokens: result.outputTokens,
          total_tokens: result.totalTokens,
          duration_ms: Date.now() - startedAt,
        }),
      );
    } catch (error) {
      if (abortSignal.aborted && record.status === 'cancelled') {
        logMemoryMigration(
          params.config,
          new MemoryMigrationEvent({
            scope: params.scope,
            status: 'cancelled',
            files_scanned: 0,
            legacy_files: 0,
            remaining_legacy_files: 0,
            batch_files: 0,
            committed: 0,
            conflicts: 0,
            failed: 0,
            agent_duration_ms: 0,
            input_tokens: 0,
            output_tokens: 0,
            total_tokens: 0,
            duration_ms: Date.now() - startedAt,
          }),
        );
        return record;
      }
      this.migrationStallCountByDomain.set(
        domain,
        (this.migrationStallCountByDomain.get(domain) ?? 0) + 1,
      );
      this.update(record, {
        status: 'failed',
        error: error instanceof Error ? error.message : String(error),
      });
      logMemoryMigration(
        params.config,
        new MemoryMigrationEvent({
          scope: params.scope,
          status: 'failed',
          files_scanned: 0,
          legacy_files: 0,
          remaining_legacy_files: 0,
          batch_files: 0,
          committed: 0,
          conflicts: 0,
          failed: 1,
          agent_duration_ms: 0,
          input_tokens: 0,
          output_tokens: 0,
          total_tokens: 0,
          duration_ms: Date.now() - startedAt,
        }),
      );
    } finally {
      this.migrationAbortControllers.delete(record.id);
      this.migrationInFlightByDomain.delete(domain);
      activeMigrationDomains.delete(domain);
    }
    return record;
  }

  // ─── Extract ──────────────────────────────────────────────────────────────────
  // （抽出 extract の処理）

  /**
   * Schedule a managed auto-memory extraction for the given session turn.
   *
   * Returns immediately with a skipped result if:
   *   - The last history turn wrote to a memory file (memory_tool)
   *   - Extraction is already running for this project (queues trailing request)
   *
   * The trailing request starts automatically when the active extraction
   * completes.
   *
   * 日本語
   * 指定されたセッションのターンについて、管理された自動メモリ抽出をスケジュールする。
   *
   * 次の場合はスキップ結果を即座に返す:
   *   - 直近の履歴ターンがメモリファイルに書き込んだ（memory_tool）
   *   - このプロジェクトで抽出が既に実行中（後続要求 trailing request としてキューに入れる）
   *
   * 後続要求は、実行中の抽出が完了すると自動的に開始される。
   *
   * 【補足】処理の流れ:
   * 1. メインエージェントがこのターンでメモリに書いた → skipped(memory_tool)。cadence を解除（disarm）
   * 2. cadence 判定（shouldSkipForCadence）でスキップ可 → skipped(cadence)。スナップショットを退避
   * 3. 履歴が退避スナップショットより短い（圧縮・巻き戻し）なら退避分を破棄。退避分が次回の末尾窓
   *    （EXTRACT_TAIL_ENTRIES）から外れそうなら skippedHistory として継ぎ足す
   * 4. シーケンス番号を付与し、同じメモリルートで抽出実行中ならキューに入れて queued を返す
   *    （セッションごとに 1 件。既にあれば最新の params で上書き）
   * 5. そうでなければ runExtract() を開始し、その Promise を返す
   * 戻り値の型 `ReturnType<...> extends Promise<infer T> ? T : never` は「runAutoMemoryExtract の
   * Promise の中身の型」を取り出す条件型（conditional type）。`as never` はその型に合わせるための強制キャスト。
   */
  async scheduleExtract(
    params: ScheduleExtractParams,
    options: { bypassCadence?: boolean } = {},
  ): Promise<
    ReturnType<typeof runAutoMemoryExtract> extends Promise<infer T> ? T : never
  > {
    const owner =
      params.projectMemoryOwner ?? params.config?.getProjectMemoryOwner?.();
    if (owner) params = { ...params, projectMemoryOwner: owner };
    const wroteUserMemory = latestHistoryWritesToUserMemory(params.history);
    if (
      historyWritesToMemory(
        latestTurnHistory(params.history) ?? params.history,
        params.projectRoot,
        owner,
      )
    ) {
      const record = makeTaskRecord(
        'extract',
        params.projectRoot,
        params.sessionId,
      );
      this.storeWith(record, {
        status: 'skipped',
        progressText: 'Skipped: main agent wrote to memory files this turn.',
        metadata: {
          skippedReason: 'memory_tool',
          historyLength: params.history.length,
        },
      });
      // The main agent's write disarms cadence but does not cover earlier
      // skipped turns. Keep that debt for the next extraction or close flush.
      // メインエージェントの書き込みは cadence を解除するが、それ以前にスキップしたターンまではカバーしない。
      // その「借り」（退避済みスナップショット）は次の抽出か、終了時の flush のために残しておく。
      this.cadenceDiscardEpoch += 1;
      const cadence = this.extractCadence.get(params.sessionId);
      if (cadence) {
        cadence.armed = false;
        cadence.skips = 0;
      }
      if (wroteUserMemory && params.config) {
        await this.recordUserMutation(
          params.projectRoot,
          params.config,
          params.now ?? new Date(),
        );
      }
      return {
        touchedTopics: [],
        skippedReason: 'memory_tool' as const,
        cursor: {
          sessionId: params.sessionId,
          updatedAt: (params.now ?? new Date()).toISOString(),
        },
      } as never;
    }

    if (!options.bypassCadence && this.shouldSkipForCadence(params)) {
      const record = makeTaskRecord(
        'extract',
        params.projectRoot,
        params.sessionId,
      );
      this.storeWith(record, {
        status: 'skipped',
        progressText:
          'Skipped: the last extraction saved nothing and recent turns still fit its window.',
        metadata: {
          skippedReason: 'cadence',
          historyLength: params.history.length,
        },
      });
      if (params.config) {
        logMemoryExtract(
          params.config,
          new MemoryExtractEvent({
            trigger: 'auto',
            status: 'skipped',
            skipped_reason: 'cadence',
            patches_count: 0,
            touched_topics: [],
            duration_ms: 0,
          }),
        );
      }
      return {
        touchedTopics: [],
        skippedReason: 'cadence' as const,
        cursor: {
          sessionId: params.sessionId,
          updatedAt: (params.now ?? new Date()).toISOString(),
        },
      } as never;
    }

    // Compaction and rewind shrink history without a session switch, so no
    // discard fires. History only grows between this session's own requests,
    // so a shorter one proves the parked snapshot predates the shrink. A flush
    // replay is exempt: it runs a snapshot a newer skip replaced.
    // 圧縮（compaction）と巻き戻し（rewind）はセッション切り替え無しに履歴を縮めるので、破棄処理は走らない。
    // このセッション自身の要求の間では履歴は伸びる一方なので、短い履歴は退避スナップショットが縮小より前の
    // ものであることの証明になる。flush による再生は対象外: それは新しいスキップに置き換えられた
    // スナップショットを実行するものだからである。
    const cadenceNow = this.extractCadence.get(params.sessionId);
    if (
      !options.bypassCadence &&
      cadenceNow?.pending !== undefined &&
      params.history.length < cadenceNow.pending.history.length
    ) {
      delete cadenceNow.pending;
    }

    if (
      cadenceNow?.pending &&
      cadenceNow.projectRoot === params.projectRoot &&
      params.history.length -
        (cadenceNow.pending.skippedFrom ?? cadenceNow.lastExtractedLength) >
        EXTRACT_TAIL_ENTRIES
    ) {
      // A long following turn can evict skipped turns from the captured tail.
      // Measured from the snapshot's own base: a carried settle moves the
      // entry's `lastExtractedLength` forward while the slice keeps the base
      // it was cut at, so the entry's base both over-reports and
      // under-reports what the tail still holds. Passing the whole slice is
      // deliberate — the fork join drops the part the tail still holds, and
      // only the captured tail itself can prove that coverage.
      // 長い後続ターンがあると、スキップしたターンが取得される末尾（tail）から押し出されうる。
      // 測定はスナップショット自身の基準から行う: 持ち越しの確定（settle）はエントリの `lastExtractedLength` を
      // 前に進めるが、スライスは切り出した時点の基準を保つので、エントリの基準では末尾に残っている範囲を
      // 多く見積もることも少なく見積もることもある。スライス全体を渡すのは意図的 — フォーク側の結合処理が
      // 末尾にまだ含まれる部分を落とし、その被覆を証明できるのは取得した末尾自身だけだからである。
      params = {
        ...params,
        skippedHistory: cadenceNow.pending.skippedHistory,
        supplementedFrom: cadenceNow.pending,
      };
    }

    // Stamp the accepted request before it can be queued or run: every
    // completion below is ordered against parked snapshots by this sequence,
    // never by history length (#13004).
    // 受け付けた要求には、キューに入ったり実行されたりする前にシーケンス番号を付ける: 以下のすべての完了は
    // 履歴長ではなくこの番号で退避スナップショットとの前後関係が判定される（#13004）。
    params = this.stampExtractSeq(params);

    const memoryRoot = getProjectMemoryQueueKey(
      getAutoMemoryRoot(params.projectRoot, params.projectMemoryOwner),
    );
    const currentTaskId = MemoryManager.activeExtracts.get(memoryRoot)?.taskId;
    // 【補足】同じメモリルートで抽出が実行中 → 後続要求としてキューへ。AsyncLocalStorage.bind は、
    // 現在の非同期コンテキスト（AsyncLocalStorage に入っている値）を後で実行される関数に束縛する。
    // Java の ThreadLocal をタスクと一緒に別スレッドへ引き継ぐのに近い。
    if (currentTaskId) {
      const queue = MemoryManager.extractQueued.get(memoryRoot) ?? new Map();
      const queued = queue.get(params.sessionId);
      const owner = queued?.owner ?? this;
      const requestEpoch = owner.cadenceDiscardEpoch;
      if (queued) {
        queued.run = AsyncLocalStorage.bind(() =>
          owner.track(
            queued.taskId,
            owner.runExtract(queued.taskId, params, requestEpoch),
          ),
        );
        const queuedRecord = owner.tasks.get(queued.taskId);
        if (queuedRecord) {
          owner.update(queuedRecord, {
            status: 'pending',
            progressText:
              'Updated trailing managed auto-memory extraction request while another extraction is running.',
            metadata: {
              queuedBehindTaskId: currentTaskId,
              historyLength: params.history.length,
              supersededAt: new Date().toISOString(),
            },
          });
        }
      } else {
        const record = makeTaskRecord(
          'extract',
          params.projectRoot,
          params.sessionId,
        );
        this.storeWith(record, {
          status: 'pending',
          progressText:
            'Queued trailing managed auto-memory extraction until the active extraction completes.',
          metadata: {
            trailing: true,
            queuedBehindTaskId: currentTaskId,
            historyLength: params.history.length,
          },
        });
        queue.set(params.sessionId, {
          taskId: record.id,
          owner: this,
          run: AsyncLocalStorage.bind(() =>
            this.track(
              record.id,
              this.runExtract(record.id, params, requestEpoch),
            ),
          ),
        });
        MemoryManager.extractQueued.set(memoryRoot, queue);
      }

      return {
        touchedTopics: [],
        skippedReason: 'queued' as const,
        cursor: {
          sessionId: params.sessionId,
          updatedAt: (params.now ?? new Date()).toISOString(),
        },
      } as never;
    }

    const record = makeTaskRecord(
      'extract',
      params.projectRoot,
      params.sessionId,
    );
    this.store(record);
    return this.track(record.id, this.runExtract(record.id, params)) as never;
  }

  /**
   * #13004: skip this turn's extraction only when the previous run for the
   * session engaged with memory and saved nothing, the skip budget is not
   * spent, every unprocessed entry still fits the next run's history tail as
   * measured at skip time, and the prompt is
   * below the compaction warning. A skip records the turn as pending for
   * {@link flushPendingExtract} and leaves the cursor untouched.
   * Arming requires a completed run, so a skip can overlap this session's own
   * extraction when that run is a trailing request with older history, and also
   * when it is a direct run whose own gate returned false (see
   * {@link recordCadenceOutcome}).
   *
   * 日本語
   * #13004: このターンの抽出をスキップするのは次の条件をすべて満たすときだけ —
   * このセッションの前回の実行がメモリに取り組んだうえで何も保存しなかった、スキップ予算を使い切っていない、
   * 未処理のエントリがすべて（スキップ時点の計測で）次回実行の履歴末尾に収まる、プロンプトが圧縮警告を
   * 下回っている。スキップしたターンは {@link flushPendingExtract} 用の保留として記録し、カーソルは動かさない。
   * 武装（arm）には完了した実行が必要なので、このセッション自身の抽出が「古い履歴を持つ後続要求」である場合や、
   * 自身のゲートが false を返した直接実行である場合（{@link recordCadenceOutcome} 参照）には、
   * スキップがその抽出と重なりうる。
   * 【補足】スキップ予算は getExtractNoopSkipTurns()（./extract-cadence.ts）。0 なら機能自体が無効。
   */
  private shouldSkipForCadence(params: ScheduleExtractParams): boolean {
    const budget = getExtractNoopSkipTurns();
    const state = this.extractCadence.get(params.sessionId);
    if (budget === 0 || !state?.armed || state.skips >= budget) return false;
    // The pressure gate lives in `runExtract`, so a pressured turn can never
    // fork. Recording it as a cadence skip would spend the experiment's budget
    // and park a snapshot on a turn that was never eligible to extract; let the
    // request through so `runExtract` records `memory_pressure` instead.
    // メモリ逼迫のゲートは `runExtract` にあるので、逼迫中のターンがフォークすることは決してない。
    // それを cadence スキップとして記録すると、実験的機能の予算を消費し、そもそも抽出対象になりえなかった
    // ターンのスナップショットを退避してしまう。要求を通して、代わりに `runExtract` に
    // `memory_pressure` として記録させる。
    if (this.isUnderMemoryPressure(params.config)) return false;
    // `/cd` and the daemon's `session/cd` relocate the project root without a
    // session switch, so no discard fires and this entry outlives the project
    // that earned it. An arm measured against one project's memory says
    // nothing about the next one's, so it must not suppress a turn there.
    // `/cd` とデーモンの `session/cd` は、セッション切り替え無しにプロジェクトルートを移動するので、
    // 破棄処理が走らず、このエントリはそれを獲得したプロジェクトより長生きする。あるプロジェクトのメモリに
    // 対して測った武装状態は別のプロジェクトについて何も語らないので、そちらのターンを抑止してはならない。
    if (state.projectRoot !== params.projectRoot) return false;
    if (params.belowCompactionWarn !== true) return false;
    // A second skip replaces the parked snapshot, so the span that must fit
    // the next run's tail starts at the snapshot's own base when one is
    // parked, not at the base a carried settle may have moved forward. The
    // park is cut and stamped from that same base: a carried settle can leave
    // `lastExtractedLength` past the live history, and slicing there would
    // park an empty snapshot and drop the turns the entry still owes.
    // 2 回目のスキップは退避スナップショットを置き換えるので、次回実行の末尾に収まるべき範囲は、退避があれば
    // 持ち越しの確定で前に進んだかもしれない基準ではなく、スナップショット自身の基準から始まる。退避も
    // 同じ基準から切り出し・番号付けする: 持ち越しの確定によって `lastExtractedLength` がライブ履歴の
    // 長さを超えていることがあり、そこで切り出すと空のスナップショットを退避して、エントリがまだ
    // 抽出すべきターンを落としてしまう。
    const pendingFrom = state.pending?.skippedFrom ?? state.lastExtractedLength;
    const pendingEntries = params.history.length - pendingFrom;
    if (
      pendingEntries < 0 ||
      pendingEntries > EXTRACT_CADENCE_MAX_PENDING_ENTRIES
    ) {
      return false;
    }
    state.skips += 1;
    state.pending = this.stampExtractSeq({
      ...params,
      skippedHistory: params.history.slice(pendingFrom),
      skippedFrom: pendingFrom,
    });
    return true;
  }

  // 【補足】抽出実行の結果を cadence 状態に反映する（runExtract の完了時に呼ばれる）。
  // 進展のあった実行が退避スナップショットを被覆していれば退避を消し、条件に応じて武装（armed）・
  // 解除・スキップ回数のリセット・lastExtractedLength の更新を行う。startEpoch が現在のエポックと
  // 異なれば（途中でセッション切り替え等があった）結果を捨てる。
  private recordCadenceOutcome(
    params: ScheduleExtractParams,
    result: Awaited<ReturnType<typeof runAutoMemoryExtract>> | undefined,
    startEpoch: number,
  ): void {
    // Both early returns below drop this run's outcome, but a completed run
    // already persisted its own project's extract cursor by the time it lands
    // here — `runAutoMemoryExtract` writes it before returning. Record what
    // that write covers before either exit can leave the entry behind it, or a
    // later flush replays a snapshot this run extracted and persists the
    // cursor backwards, which the next run then reads as a reason to re-scan
    // everything after it. Only the snapshot this run's own root parked is
    // covered: after a `/cd` the entry belongs to the live root, whose newer
    // snapshot this run never extracted (see the guard below).
    // Coverage is an ordering test, not a length test: a run scheduled before
    // the snapshot was parked cannot have seen its turns, and its
    // `processedOffset` counts entries in its own (possibly pre-compaction)
    // index space, so it must never delete that snapshot.
    //
    // 日本語
    // 下の 2 つの早期 return はどちらもこの実行の結果を捨てるが、完了した実行はここに来る時点で既に
    // 自プロジェクトの抽出カーソルを永続化している — `runAutoMemoryExtract` は戻る前にそれを書く。
    // どちらかの出口がエントリを取り残す前に、その書き込みが何を被覆したかを記録しておく。そうしないと、
    // 後の flush がこの実行で抽出済みのスナップショットを再生してカーソルを後退させ、次の実行がそれを
    // 「以降をすべて再走査する理由」と読んでしまう。被覆とみなすのは、この実行自身のルートが退避した
    // スナップショットだけ: `/cd` の後はエントリが現在のルートに属し、その新しいスナップショットを
    // この実行は抽出していない（下のガード参照）。
    // 被覆は長さではなく順序で判定する: スナップショット退避より前にスケジュールされた実行はそのターンを
    // 見ていないはずであり、その `processedOffset` は自身の（圧縮前かもしれない）インデックス空間で
    // エントリを数えているので、決してそのスナップショットを削除してはならない。
    const runSeq = this.seqOfExtractParams(params);
    // A replay can preserve a cursor ahead of its snapshot without consuming
    // any turns. Only actual extraction progress establishes coverage.
    // 再生（replay）は、ターンを一切消費せずにスナップショットより先のカーソルを保持することがある。
    // 被覆を立証するのは実際の抽出の進展だけ。
    const madeProgress = result?.madeGenuineProgress === true;
    if (madeProgress && result && !result.skippedReason) {
      const covered = this.extractCadence.get(params.sessionId);
      if (
        covered?.pending !== undefined &&
        covered.pending.projectRoot === params.projectRoot &&
        runSeq > this.seqOfExtractParams(covered.pending) &&
        (result.cursor.processedOffset ?? 0) >= covered.pending.history.length
      ) {
        delete covered.pending;
      }
    }
    if (startEpoch !== this.cadenceDiscardEpoch) return;
    if (getExtractNoopSkipTurns() === 0) {
      this.extractCadence.delete(params.sessionId);
      return;
    }
    // A run that never forked because the runtime was under memory pressure
    // says nothing about the cadence: keep the arm and its remaining budget for
    // the next unpressured turn instead of taking the failed/unconsumed branch
    // below, which would disarm it.
    // ランタイムのメモリ逼迫でフォークしなかった実行は cadence について何も語らない: 下の「失敗/未消費」の
    // 分岐（武装を解除してしまう）に入らず、武装と残りの予算を次の逼迫していないターンのために残す。
    if (result?.skippedReason === 'memory_pressure') return;
    // `/cd` relocates the live Config in place and fires no discard, so a run
    // still in flight for the old root lands here afterwards. It describes
    // another project's memory and must not re-key the entry or drop the
    // snapshot the new root parked. Compare the live root, not the carried
    // entry's, or the first run after a `/cd` could never re-arm the cadence.
    // `/cd` はライブの Config をその場で移動させ、破棄処理を走らせないので、旧ルートのためにまだ実行中だった
    // 実行が後からここに来る。それは別プロジェクトのメモリについての結果なので、エントリのキーを付け替えたり、
    // 新ルートが退避したスナップショットを捨てたりしてはならない。比較するのは持ち越されたエントリのルートでは
    // なくライブのルート。そうしないと `/cd` 後の最初の実行が cadence を再武装できなくなる。
    const liveProjectRoot = params.config?.getProjectRoot?.();
    if (
      liveProjectRoot !== undefined &&
      liveProjectRoot !== params.projectRoot
    ) {
      return;
    }
    // A failed, unconsumed, or never-forked run retries without dropping
    // skipped history.
    // 失敗した、履歴を消費しきれなかった、またはフォークしなかった実行は、スキップ済み履歴を捨てずに再試行する。
    // 【補足】このときは武装を解除してスキップ回数を 0 に戻す（次のターンは必ず抽出する）。
    if (
      !result ||
      !madeProgress ||
      (!result.skippedReason &&
        (result.cursor.processedOffset ?? 0) < params.history.length)
    ) {
      const state = this.extractCadence.get(params.sessionId);
      if (state) {
        state.armed = false;
        state.skips = 0;
      }
      return;
    }
    if (result.skippedReason) return;
    // A snapshot parked after this run was scheduled cannot have been covered
    // by it — whether the run is a trailing request with older history or a
    // direct run a compaction made shorter than the parked snapshot. Keep
    // that skipped turn pending rather than treating it as extracted, and
    // keep its spent skip budget: the carried turn is still un-extracted, so
    // refunding here would let a streak reach twice the documented N.
    // Conversely, a snapshot parked before this run was scheduled is owed
    // across this settle only when the coverage delete above did not already
    // consume it.
    // この実行のスケジュール後に退避されたスナップショットは、この実行では被覆されえない — 実行が古い履歴を
    // 持つ後続要求であれ、圧縮によって退避スナップショットより短くなった直接実行であれ。そのスキップした
    // ターンは抽出済み扱いにせず保留のまま残し、消費済みのスキップ予算もそのままにする: 持ち越したターンは
    // まだ未抽出なので、ここで予算を払い戻すと連続スキップが文書化された N の 2 倍に達しうる。
    // 逆に、この実行のスケジュール前に退避されたスナップショットは、上の被覆削除で既に消費されていない
    // 場合に限り、この確定をまたいで持ち越す。
    const carried = this.extractCadence.get(params.sessionId);
    const previous = carried?.pending;
    // Root agreement is part of the debt test, not implied by the ordering:
    // this settle re-keys the entry to `params.projectRoot`, and a snapshot
    // parked under another root (`/cd` away and back while this run was in
    // flight) must not follow the re-key — the supplement gate compares the
    // entry's root alone and would splice foreign turns into this root's
    // extraction, skip budget included.
    // ルートの一致は「借り」判定の一部であり、順序から自動的に導かれるものではない: この確定はエントリの
    // キーを `params.projectRoot` に付け替えるが、別のルートの下で退避されたスナップショット（この実行の
    // 実行中に `/cd` で移動して戻ってきた場合）はその付け替えに付いていってはならない — 継ぎ足しのゲートは
    // エントリのルートだけを比較するので、他プロジェクトのターンをスキップ予算ごとこのルートの抽出に
    // 継ぎ足してしまう。
    // 【補足】最後に新しいエントリを書き込む。armed は「抽出エージェントが取り組んだ（extractorEngaged）のに
    // 何も保存しなかった（touchedTopics が空）」ときだけ true になる。`...(carry && { pending: previous })` は
    // carry が true のときだけ pending プロパティを追加する書き方。
    const carry =
      previous !== undefined &&
      previous.projectRoot === params.projectRoot &&
      runSeq < this.seqOfExtractParams(previous);
    this.extractCadence.set(params.sessionId, {
      projectRoot: params.projectRoot,
      armed:
        result.extractorEngaged === true && result.touchedTopics.length === 0,
      skips: carry ? (carried?.skips ?? 0) : 0,
      lastExtractedLength: params.history.length,
      lastSettledSeq: runSeq,
      ...(carry && { pending: previous }),
    });
  }

  /**
   * Turns a parked #13004 skip still owes the next extraction, in raw history
   * entries; 0 when nothing is parked. Callers use it to report a boundary that
   * is about to drop those turns rather than flush them.
   *
   * 日本語
   * 退避された #13004 のスキップが次の抽出に対してまだ「借り」ているターン数（生の履歴エントリ数）。
   * 何も退避されていなければ 0。呼び出し元は、flush せずにそれらのターンを捨てようとしている境界を
   * 報告するのに使う。
   */
  pendingExtractTurns(sessionId: string): number {
    return (
      this.extractCadence.get(sessionId)?.pending?.skippedHistory?.length ?? 0
    );
  }

  /**
   * Runs one extraction for turns the cadence skipped, before an ACP session
   * close discards them. Other boundaries (compaction, `/clear`, `/resume`,
   * `/branch`, process exit) do not flush: the experiment accepts losing up to
   * N skipped turns there. The extraction reads the session's cache-safe
   * params and checks the live session id, so the caller awaits it while the
   * session is still current.
   *
   * Resolves `true` only when the pending turns were extracted. Resolves
   * `false` when this call did not settle within `timeoutMs`, when the run
   * extracted nothing (skipped or threw — the turns stay recorded so a later
   * boundary can retry them), when the snapshot went stale before it ran, and
   * when the budget expired while the shared run was parked or mid-fork: the
   * run is then abandoned — its scheduled extraction is aborted — rather
   * than left to run after the caller has moved on, and the pending turns
   * stay recorded for a later boundary.
   * Overlapping calls for one session share a single run while keeping their
   * own timeout. That shared run is tracked here, not in `inFlight`, so
   * `drain()` does not wait for the flush wrapper itself — but the extraction
   * it schedules goes through `scheduleExtract` and `track`, so `drain()` does
   * wait for that extraction while it runs.
   *
   * 日本語
   * ACP セッションのクローズでスキップ済みターンが捨てられる前に、cadence がスキップしたターンについて
   * 抽出を 1 回実行する。他の境界（圧縮、`/clear`、`/resume`、`/branch`、プロセス終了）では flush しない:
   * この実験的機能は、そこで最大 N ターンのスキップ分を失うことを許容している。抽出はセッションの
   * キャッシュ安全なパラメータを読み、ライブのセッション ID を確認するので、呼び出し元はセッションが
   * まだ現在のものである間にこれを await する。
   *
   * `true` で解決するのは保留ターンが抽出された場合だけ。次の場合は `false` で解決する: この呼び出しが
   * `timeoutMs` 以内に決着しなかった、実行が何も抽出しなかった（スキップまたは例外 — ターンは記録されたまま
   * なので後の境界で再試行できる）、実行前にスナップショットが古くなった、共有の実行が待機中またはフォーク中に
   * 予算が尽きた — その場合、実行は呼び出し元が先へ進んだ後も走り続けるのではなく放棄され（スケジュールされた
   * 抽出は中断される）、保留ターンは後の境界のために記録されたまま残る。
   * 1 つのセッションに対する重なった呼び出しは、それぞれのタイムアウトを保ちながら 1 本の実行を共有する。
   * その共有実行は `inFlight` ではなくここ（extractFlushRuns）で追跡するので、`drain()` は flush のラッパー自体は
   * 待たない — ただしそれがスケジュールする抽出は `scheduleExtract` と `track` を通るので、`drain()` は
   * その抽出の実行中はそれを待つ。
   * 【補足】呼び出し元: packages/cli/src/acp-integration/acpAgent.ts（セッションクローズ時。失敗時は
   * pendingExtractTurns() で失われるターン数を報告する）。
   */
  async flushPendingExtract(
    sessionId: string,
    timeoutMs: number,
  ): Promise<boolean> {
    const pending = this.extractCadence.get(sessionId)?.pending;
    if (!pending) return true;
    // Join a run only when it was started for this same snapshot: a skip that
    // landed while an older run was parked replaced `pending`, and that run's
    // answer describes turns this caller did not ask about.
    // 同じスナップショットのために開始された実行にだけ合流する: 古い実行が待機している間に来たスキップは
    // `pending` を置き換えており、その古い実行の答えはこの呼び出し元が尋ねていないターンについてのものである。
    let entry = this.extractFlushRuns.get(sessionId);
    if (!entry || entry.pending !== pending) {
      const deadline = Date.now() + timeoutMs;
      const run = this.runPendingExtractFlush(sessionId, pending, deadline);
      entry = { pending, run };
      this.extractFlushRuns.set(sessionId, entry);
      const started = entry;
      void run.then(() => {
        if (this.extractFlushRuns.get(sessionId) === started) {
          this.extractFlushRuns.delete(sessionId);
        }
      });
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        entry.run,
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => {
            debugLogger.warn(
              'Pending auto-memory extraction did not settle in time.',
              sessionId,
              timeoutMs,
            );
            resolve(false);
          }, timeoutMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Drops the #13004 cadence state of the sessions a switch leaves and enters.
   * Skipped turns are not flushed there, and a resumed id must not inherit an
   * earlier skip.
   *
   * 日本語
   * セッション切り替えで離れるセッションと入るセッションの、#13004 の cadence 状態を破棄する。
   * そこではスキップ済みターンは flush されず、再開された ID が以前のスキップを引き継いではならない。
   * 【補足】呼び出し元: config/config.ts のセッション切り替え処理。エポックを進めて実行中の結果も無効化する。
   */
  discardExtractCadence(...sessionIds: string[]): void {
    this.cadenceDiscardEpoch += 1;
    for (const sessionId of sessionIds) this.extractCadence.delete(sessionId);
  }

  /**
   * #13004: drops only the parked skipped-turn snapshot of one session, where
   * a history shrink no `scheduleExtract` gets to observe (compaction, then a
   * turn ending cancelled) would otherwise leave it parked above the live
   * history — and the flush's `bypassCadence` exempts its replay from the
   * shrink guard that deletes observed shrinks. Unlike
   * {@link discardExtractCadence} this does not bump the discard epoch, so
   * other sessions' in-flight cadence outcomes in this manager survive it.
   *
   * 日本語
   * #13004: 1 つのセッションの退避されたスキップ済みターンのスナップショットだけを破棄する。`scheduleExtract` が
   * 観測できない履歴の縮小（圧縮の後、ターンがキャンセルで終わる場合）があると、スナップショットはライブ履歴より
   * 長いまま退避され続けてしまう — しかも flush の `bypassCadence` は、観測された縮小を削除する縮小ガードから
   * その再生を除外する。{@link discardExtractCadence} と違い破棄エポックを進めないので、このマネージャー内の
   * 他セッションの実行中の cadence 結果は影響を受けない。
   * 【補足】呼び出し元: packages/core/src/core/client.ts の setHistory() / truncateHistory()（履歴の置き換え・切り詰め時）。
   */
  invalidatePendingExtract(sessionId: string, owner?: Config): void {
    const state = this.extractCadence.get(sessionId);
    if (!state) return;
    // Ownership: the snapshot was cut from the history of the Config that
    // scheduled it. A subagent's derived Config shares this manager and the
    // base Config's session id while compacting a chat of its own, so its
    // shrink says nothing about that history and must not drop the snapshot.
    // 所有権: スナップショットはそれをスケジュールした Config の履歴から切り出されたもの。サブエージェントの
    // 派生 Config は、自分のチャットを圧縮しつつこのマネージャーとベース Config のセッション ID を共有するので、
    // その縮小はこの履歴について何も語らず、スナップショットを捨ててはならない。
    if (
      owner !== undefined &&
      state.pending?.config !== undefined &&
      state.pending.config !== owner
    ) {
      return;
    }
    delete state.pending;
  }

  /**
   * The shared body behind {@link flushPendingExtract}: waits for the project
   * slot, then extracts the pending snapshot unless it went stale or the run
   * outlived `deadline` (the creating caller's budget, which bounds the run
   * itself, not only that caller's wait), and settles the cadence entry exactly
   * once whenever it does run. A run abandoned for its deadline leaves the
   * entry pending instead. Never rejects, so a boundary always gets a boolean.
   *
   * 日本語
   * {@link flushPendingExtract} の背後にある共有の本体: プロジェクトの実行枠（slot）が空くのを待ち、
   * スナップショットが古くなっているか、実行が `deadline`（作成した呼び出し元の予算。その呼び出し元の待ちだけで
   * なく実行自体を制限する）を過ぎていない限り、保留スナップショットを抽出する。実行した場合は cadence エントリを
   * ちょうど 1 回だけ確定する。期限切れで放棄された実行はエントリを保留のまま残す。決して reject しないので、
   * 境界は常に boolean を受け取る。
   */
  private async runPendingExtractFlush(
    sessionId: string,
    pending: ScheduleExtractParams,
    deadline: number,
  ): Promise<boolean> {
    // The deadline cancels the run, not only the wait: a budget that expires
    // mid-fork aborts the extraction instead of letting it run against a
    // Config the close path has since torn down. Abandoned outcomes resolve
    // false below and leave the entry pending for a later boundary.
    // 期限は待ちだけでなく実行もキャンセルする: フォーク中に予算が尽きたら、クローズ処理が既に解体した Config に
    // 対して抽出を走らせ続けるのではなく中断する。放棄された結果は下で false に解決し、エントリは後の境界の
    // ために保留のまま残す。
    // 【補足】killer は期限到達時に controller.abort() を呼ぶタイマー。末尾の finally で clearTimeout される。
    const controller = new AbortController();
    const killer = setTimeout(
      () => {
        controller.abort();
      },
      Math.max(0, deadline - Date.now()),
    );
    try {
      // This session's own in-flight or trailing extraction may hold the
      // slot, and so can a run recorded for a session this Config has since
      // left: `startNewSession()` mutates one canonical Config in place, so
      // this manager outlives the session id, and both maps are keyed by
      // memory root/taskId rather than by session. Wait for it and for any
      // trailing request it starts.
      // このセッション自身の実行中または後続の抽出が枠を握っていることがあり、この Config が既に離れたセッション
      // のために記録された実行も同様である: `startNewSession()` は 1 つの正規の Config をその場で書き換えるので、
      // このマネージャーはセッション ID より長生きし、どちらの Map もセッションではなくメモリルート/taskId を
      // キーにしている。それと、それが開始する後続要求を待つ。
      // 【補足】`for (;;)` は無限ループ。実行中の抽出が無くなるまで、その Promise を待ち続ける（失敗も無視）。
      const memoryRoot = getProjectMemoryQueueKey(
        getAutoMemoryRoot(pending.projectRoot, pending.projectMemoryOwner),
      );
      for (;;) {
        const running = MemoryManager.activeExtracts.get(memoryRoot);
        const active = running?.owner.inFlight.get(running.taskId);
        if (!active) break;
        await active.catch(() => undefined);
      }
      // `pending.config` is the live Config, which `startNewSession()` mutates
      // in place, so a flush that outlived its boundary would otherwise fork
      // against the *incoming* session: both sides of the cache-safe mismatch
      // guard move together and it never fires. The session this snapshot
      // describes is gone, so drop it rather than keep its history alive for a
      // retry no boundary will ever ask for.
      // `pending.config` はライブの Config で、`startNewSession()` はそれをその場で書き換える。そのため境界を
      // 過ぎて生き残った flush は、そうしなければ「入ってくる」セッションに対してフォークしてしまう: キャッシュ
      // 安全性の不一致ガードの両側が一緒に動くので、ガードは決して発火しない。このスナップショットが表す
      // セッションはもう無いので、どの境界も要求しない再試行のために履歴を保持し続けるのではなく、破棄する。
      const liveSessionId = pending.config?.getSessionId();
      if (liveSessionId !== undefined && liveSessionId !== pending.sessionId) {
        this.extractCadence.delete(sessionId);
        return false;
      }
      // `/cd` mutates that same live Config in place too
      // (`relocateWorkingDirectory`), and the fork's conversation comes from
      // the session's cache-safe capture, not from this snapshot's history:
      // running a snapshot earned in project A after the session moved to B
      // would read B's turns against A's memory and write A's memory from
      // them. The session-id guard above cannot see a relocation, so check
      // the root the same way. Only refuse this snapshot: the session lives on
      // across a `/cd`, so a skip in the new root can have parked a newer one
      // behind this flush, and that one is still owed the run.
      // `/cd` も同じライブ Config をその場で書き換え（`relocateWorkingDirectory`）、フォークの会話内容は
      // このスナップショットの履歴ではなく、セッションのキャッシュ安全なキャプチャから来る: プロジェクト A で
      // 得たスナップショットを、セッションが B に移った後に実行すると、B のターンを A のメモリに照らして読み、
      // それを元に A のメモリへ書き込んでしまう。上のセッション ID ガードは移動を検知できないので、ルートも同様に
      // 確認する。拒否するのはこのスナップショットだけ: セッションは `/cd` をまたいで続くので、新しいルートでの
      // スキップがこの flush の後ろにより新しいスナップショットを退避していることがあり、それにはまだ実行の借りがある。
      const liveProjectRoot = pending.config?.getProjectRoot?.();
      if (
        liveProjectRoot !== undefined &&
        liveProjectRoot !== pending.projectRoot
      ) {
        if (this.extractCadence.get(sessionId)?.pending === pending) {
          this.extractCadence.delete(sessionId);
        }
        return false;
      }
      // The deadline bounds the run, not only the wait: a flush that outlived
      // its boundary must not fork an extraction the close path has already
      // torn the Config down under. Leave the snapshot pending so a later
      // boundary can retry the turns.
      // 期限は待ちだけでなく実行も制限する: 境界を過ぎて生き残った flush は、クローズ処理が既に Config を
      // 解体した後で抽出をフォークしてはならない。スナップショットは保留のまま残し、後の境界がそのターンを
      // 再試行できるようにする。
      if (Date.now() >= deadline) {
        // The loss is real at a close, where no later boundary comes: say so
        // rather than returning false silently.
        // 後の境界が来ないクローズでは損失は現実のものになる: 黙って false を返すのではなく、そう警告する。
        const owedTurns = pending.skippedHistory?.length ?? 0;
        debugLogger.warn(
          `#13004: the auto-memory flush expired before it could run; ${owedTurns} skipped turn(s) stay owed.`,
          {
            sessionId,
            reason: 'flush_deadline_expired',
            owedTurns,
          },
        );
        return false;
      }
      // The entry no longer holds this snapshot: a newer run for the session
      // completed while the slot was held (leaving its own coverage, or a
      // dropped snapshot behind) or a newer skip replaced it. Either way the
      // state it carries describes turns this run never extracted, and
      // replaying it forks over content that was already covered and persists
      // the cursor backwards, which the next run then reads as a reason to
      // re-scan everything after it. A replacement that *shrank* under the
      // snapshot (compaction, then another skip) is the same case: the length
      // test below cannot see it, because a shrink rewrites the cursor
      // downward while the parked snapshot keeps a length no live history has.
      // Leave the newer entry alone; only clear one this snapshot still owns.
      //
      // 日本語
      // エントリがもうこのスナップショットを保持していない: 枠が握られている間にこのセッションのより新しい
      // 実行が完了した（自分の被覆を残したか、スナップショットを捨てた）か、より新しいスキップが置き換えた。
      // いずれにせよ、そのエントリの状態はこの実行が抽出していないターンについてのものであり、それを再生すると
      // 既に被覆された内容に対してフォークし、カーソルを後退させて永続化してしまう。次の実行はそれを
      // 「以降をすべて再走査する理由」と読む。スナップショットの下で「縮んだ」置き換え（圧縮の後に別のスキップ）も
      // 同じケースで、下の長さテストでは検知できない。縮小はカーソルを下向きに書き換える一方で、退避スナップショット
      // はどのライブ履歴も持たない長さを保持しているからである。新しいエントリには手を付けず、このスナップショットが
      // まだ所有しているエントリだけを消す。
      const state = this.extractCadence.get(sessionId);
      // A deleted entry owns nothing: the snapshot was discarded while this
      // run was parked (a session switch, compaction, or another flush's
      // coverage), so replaying it would fork turns no live state claims and
      // persist their cursor over the live one.
      // 削除されたエントリは何も所有しない: この実行が待機している間にスナップショットが破棄された
      // （セッション切り替え、圧縮、または別の flush による被覆）ので、それを再生するとどのライブ状態も主張しない
      // ターンをフォークし、そのカーソルをライブのカーソルの上に永続化してしまう。
      if (state === undefined || state.pending !== pending) return false;
      // Staleness is an ordering test plus a length test: only a run
      // scheduled AFTER this snapshot was parked can have covered it, and a
      // bare length comparison mis-dates post-compaction settles (a run can
      // carry a longer length from a different index space).
      // 古さの判定は順序テストと長さテストの組み合わせ: このスナップショットの退避「後」にスケジュールされた実行
      // だけがそれを被覆しえ、単純な長さ比較は圧縮後の確定の時期を取り違える（実行は別のインデックス空間由来の
      // より長い長さを持ち越しうる）。
      if (
        state !== undefined &&
        state.lastSettledSeq !== undefined &&
        state.lastSettledSeq > this.seqOfExtractParams(pending) &&
        state.lastExtractedLength >= pending.history.length
      ) {
        this.extractCadence.delete(sessionId);
        return false;
      }
      const result = await this.scheduleExtract(
        this.cloneExtractParams(pending, {
          abortSignal: controller.signal,
          flushReplay: true,
        }),
        {
          bypassCadence: true,
        },
      );
      // Nothing was extracted (session mismatch, memory pressure, a queued
      // slot, or the throw below): keep the entry so the next boundary retries
      // the same turns instead of a no-op consuming them.
      // 何も抽出されなかった（セッション不一致、メモリ逼迫、キュー待ちになった枠、または下の例外）: エントリを残し、
      // 何もしない実行がターンを消費してしまうのではなく、次の境界が同じターンを再試行できるようにする。
      if (
        !result ||
        result.madeGenuineProgress !== true ||
        result.skippedReason ||
        (result.cursor.processedOffset ?? 0) < pending.history.length
      ) {
        return false;
      }
      // The run re-armed the cadence under the session this boundary is
      // leaving behind, and `/resume` restores that id — drop the entry so a
      // resumed session inherits no skip. The next completed run re-arms from
      // scratch, including on the compaction boundary, where the session
      // lives on. Only when this snapshot still owns the entry: a skip that
      // landed while this run was parked left a newer snapshot pending, and
      // that one describes turns this run never extracted.
      // この実行は、この境界が置き去りにするセッションの下で cadence を再武装しており、`/resume` はその ID を
      // 復元する — エントリを削除して、再開されたセッションがスキップを引き継がないようにする。次に完了する実行が
      // ゼロから再武装する（セッションが続く圧縮の境界でも同様）。削除するのは、このスナップショットがまだ
      // エントリを所有している場合だけ: この実行の待機中に来たスキップはより新しいスナップショットを保留しており、
      // それはこの実行が抽出していないターンを表す。
      const settled = this.extractCadence.get(sessionId);
      if (!settled?.pending || settled.pending === pending) {
        this.extractCadence.delete(sessionId);
      }
      return true;
    } catch (error) {
      debugLogger.warn(
        'Failed to flush pending auto-memory extraction.',
        error,
      );
      return false;
    } finally {
      clearTimeout(killer);
    }
  }

  /**
   * True when the runtime is under hard or critical memory pressure, as
   * reported by the shared MemoryPressureMonitor (#5147). The monitor is
   * cgroup-aware and compares RSS/heap against their actual limits as a
   * ratio, so this adapts to `--max-old-space-size`, containers, and large
   * hosts alike — unlike an absolute megabyte threshold. Returns false when
   * no monitor is wired (e.g. unit tests, headless), so extraction proceeds
   * normally in those contexts.
   *
   * 日本語
   * 共有の MemoryPressureMonitor（#5147）が報告するランタイムのメモリ逼迫度が hard または critical のとき true。
   * モニターは cgroup を認識し、RSS/ヒープを実際の上限に対する比率で比較するので、絶対的なメガバイトの
   * しきい値と違い、`--max-old-space-size`、コンテナ、大きなホストのいずれにも適応する。モニターが
   * 接続されていない場合（例: 単体テスト、ヘッドレス）は false を返すので、そこでは抽出は通常どおり進む。
   * 【補足】`?.()` はオプショナルコール: メソッドが存在しなければ呼ばずに undefined を返す。
   */
  private isUnderMemoryPressure(config?: Config): boolean {
    const level = config?.getMemoryPressureMonitor?.()?.getPressureLevel?.();
    return level === 'hard' || level === 'critical';
  }

  /**
   * Whether the project-scope metadata migration has given up for this
   * process. Every gate that pauses consolidation on a pending migration has
   * to consult this — a stalled migration never drains its candidates, so a
   * gate that ignores the stall would suppress consolidation forever. Shared
   * so the scheduled and manual paths cannot disagree on the key or the limit.
   *
   * 日本語
   * プロジェクトスコープのメタデータ移行が、このプロセスで諦められた（停滞上限に達した）かどうか。
   * 移行の保留中に統合（consolidation = dream）を一時停止するゲートは、どれもこれを参照しなければならない —
   * 停滞した移行は候補を消化しきることがないので、停滞を無視するゲートは統合を永久に抑止してしまう。
   * 共有関数にしているのは、スケジュール実行と手動実行の経路がキーや上限で食い違わないようにするため。
   */
  private isProjectMigrationStalled(
    projectRoot: string,
    owner?: ProjectMemoryOwner,
  ): boolean {
    return (
      (this.migrationStallCountByDomain.get(
        `project:${getAutoMemoryRoot(projectRoot, owner)}`,
      ) ?? 0) >= MIGRATION_STALL_LIMIT
    );
  }

  // 【補足】抽出の本体。activeExtracts にこのタスクを登録して running にし、メモリ逼迫なら skipped、
  // そうでなければ runAutoMemoryExtract（./extract.ts。フォークエージェントで LLM に事実を抽出させる）を実行。
  // 結果で cadence 状態・タスクレコード・テレメトリを更新する。finally で activeExtracts を外し、
  // 同じメモリルートの待機要求（startQueuedExtract）を開始する。
  private async runExtract(
    taskId: string,
    params: ScheduleExtractParams,
    // Captured when the request was queued: a bump landing while it waited must
    // discard its outcome too, and `finally` starts it after that bump.
    // 要求がキューに入った時点で取得する: 待機中に起きたエポック増加でもその結果を捨てねばならず、
    // `finally` はその増加の後にこれを開始する。
    queuedEpoch?: number,
  ): Promise<Awaited<ReturnType<typeof runAutoMemoryExtract>>> {
    const record = this.tasks.get(taskId)!;

    // A request that waited in `extractQueued` can outlive the parked snapshot
    // its supplement was cut from: `recordCadenceOutcome` deletes that snapshot
    // once a concurrent run covers it, and `startQueuedExtract` re-enters here
    // without re-deriving anything. Replaying the orphaned slice would re-feed
    // turns the covering run already extracted. A flush replay carries no
    // stamp, so the slice the flush exists to extract survives this check.
    // `extractQueued` で待っていた要求は、継ぎ足し分の切り出し元である退避スナップショットより長生きすることがある:
    // `recordCadenceOutcome` は並行実行がそれを被覆するとそのスナップショットを削除し、`startQueuedExtract` は
    // 何も再計算せずにここへ再入する。宙に浮いたスライスを再生すると、被覆した実行が既に抽出したターンを再投入
    // してしまう。flush の再生はこの印（supplementedFrom）を持たないので、flush が抽出すべきスライスは
    // この確認を通過する。
    const supplementedFrom = params.supplementedFrom;
    if (
      supplementedFrom !== undefined &&
      this.extractCadence.get(params.sessionId)?.pending !== supplementedFrom
    ) {
      params = this.cloneExtractParams(params, {
        skippedHistory: undefined,
        supplementedFrom: undefined,
      });
    }

    const memoryRoot = getProjectMemoryQueueKey(
      getAutoMemoryRoot(params.projectRoot, params.projectMemoryOwner),
    );
    MemoryManager.activeExtracts.set(memoryRoot, { taskId, owner: this });
    this.update(record, {
      status: 'running',
      progressText: 'Running managed auto-memory extraction.',
      metadata: { historyLength: params.history.length },
    });

    const t0 = Date.now();
    const cadenceEpoch = queuedEpoch ?? this.cadenceDiscardEpoch;
    try {
      // Memory-pressure gate. Checked inside try so the finally block
      // always runs — activeExtracts is cleaned up
      // and startQueuedExtract is called regardless of the gate outcome.
      // メモリ逼迫のゲート。try の中で判定するので finally ブロックは必ず実行される —
      // ゲートの結果に関わらず activeExtracts は片付けられ、startQueuedExtract が呼ばれる。
      if (this.isUnderMemoryPressure(params.config)) {
        debugLogger.warn('Skipping extract: memory pressure too high.');
        this.update(record, {
          status: 'skipped',
          progressText: 'Skipped: memory pressure too high for extraction.',
          metadata: { skippedReason: 'memory_pressure' },
        });
        if (params.config) {
          logMemoryExtract(
            params.config,
            new MemoryExtractEvent({
              trigger: 'auto',
              status: 'skipped',
              skipped_reason: 'memory_pressure',
              patches_count: 0,
              touched_topics: [],
              duration_ms: 0,
            }),
          );
        }
        return {
          touchedTopics: [],
          skippedReason: 'memory_pressure' as const,
          cursor: {
            sessionId: params.sessionId,
            updatedAt: (params.now ?? new Date()).toISOString(),
          },
        };
      }

      const result = await runAutoMemoryExtract(params);
      this.recordCadenceOutcome(params, result, cadenceEpoch);
      if (result.touchedUserScope && params.config) {
        await this.recordUserMutation(
          params.projectRoot,
          params.config,
          params.now ?? new Date(),
        );
      }
      const durationMs = Date.now() - t0;
      const skippedReason = result.skippedReason;
      const status = skippedReason ? 'skipped' : 'completed';
      this.update(record, {
        status,
        progressText:
          result.systemMessage ??
          (skippedReason
            ? `Skipped: ${skippedReason.replaceAll('_', ' ')}.`
            : result.touchedTopics.length > 0
              ? `Managed auto-memory updated: ${result.touchedTopics.join(', ')}.`
              : 'Managed auto-memory extraction completed without durable changes.'),
        metadata: {
          touchedTopics: result.touchedTopics,
          processedOffset: result.cursor.processedOffset,
          skippedReason,
        },
      });
      if (params.config) {
        logMemoryExtract(
          params.config,
          new MemoryExtractEvent({
            trigger: 'auto',
            status,
            ...(skippedReason ? { skipped_reason: skippedReason } : {}),
            patches_count: result.touchedTopics.length,
            touched_topics: result.touchedTopics,
            duration_ms: durationMs,
          }),
        );
      }
      return result;
    } catch (error) {
      const durationMs = Date.now() - t0;
      this.recordCadenceOutcome(params, undefined, cadenceEpoch);
      this.update(record, {
        status: 'failed',
        error: error instanceof Error ? error.message : String(error),
      });
      if (params.config) {
        logMemoryExtract(
          params.config,
          new MemoryExtractEvent({
            trigger: 'auto',
            status: 'failed',
            patches_count: 0,
            touched_topics: [],
            duration_ms: durationMs,
          }),
        );
      }
      throw error;
    } finally {
      if (MemoryManager.activeExtracts.get(memoryRoot)?.taskId === taskId) {
        MemoryManager.activeExtracts.delete(memoryRoot);
      }
      // A queued extraction has no caller left to inform: scheduleExtract
      // already returned a 'queued' result, and the task record plus the
      // telemetry event carry the failure. Without this handler the rejection
      // reaches the process-wide unhandledRejection handler.
      // キューに入った抽出には結果を知らせる呼び出し元がもういない: scheduleExtract は既に 'queued' の結果を返しており、
      // 失敗はタスクレコードとテレメトリイベントが伝える。このハンドラが無いと、reject がプロセス全体の
      // unhandledRejection ハンドラまで届いてしまう。
      void this.startQueuedExtract(memoryRoot).catch((error: unknown) => {
        debugLogger.warn(
          'Failed to run queued managed auto-memory extraction.',
          error,
        );
      });
    }
  }

  // 【補足】メモリルートが空いていれば、キューの先頭（Map の挿入順で最も古いセッション）の待機要求を取り出して実行する。
  private async startQueuedExtract(memoryRoot: string): Promise<void> {
    if (MemoryManager.activeExtracts.has(memoryRoot)) return;
    const queue = MemoryManager.extractQueued.get(memoryRoot);
    const next = queue?.entries().next().value;
    if (!queue || !next) return;
    const [sessionId, request] = next;
    queue.delete(sessionId);
    if (queue.size === 0) MemoryManager.extractQueued.delete(memoryRoot);
    await request.run();
  }

  // ─── Skill review ─────────────────────────────────────────────────────────────
  // （スキルレビュー）

  // 【補足】スキルレビュー（会話から再利用可能なスキルを自動作成するエージェント）をスケジュールする。
  // 呼び出し元: packages/core/src/core/client.ts。同期メソッドで、次の場合はスキップ結果を返す:
  // 無効化 / セッション中にスキルを変更済み / ツール呼び出し回数がしきい値未満 / config 無し / 同プロジェクトで実行中。
  scheduleSkillReview(
    params: ScheduleSkillReviewParams,
  ): SkillReviewScheduleResult {
    if (params.enabled === false) {
      return { status: 'skipped', skippedReason: 'disabled' };
    }

    if (params.skillsModified) {
      return { status: 'skipped', skippedReason: 'skills_modified_in_session' };
    }

    const threshold = params.threshold ?? AUTO_SKILL_THRESHOLD;
    if (params.toolCallCount < threshold) {
      return { status: 'skipped', skippedReason: 'below_threshold' };
    }

    if (!params.config) {
      return { status: 'skipped', skippedReason: 'disabled' };
    }

    const existingTaskId = this.skillReviewInFlightByProject.get(
      params.projectRoot,
    );
    if (existingTaskId) {
      return {
        status: 'skipped',
        skippedReason: 'already_running',
        taskId: existingTaskId,
      };
    }

    const record = makeTaskRecord(
      'skill-review',
      params.projectRoot,
      params.sessionId,
    );
    this.storeWith(record, {
      status: 'running',
      progressText: 'Running managed skill review.',
      metadata: {
        historyLength: params.history.length,
        toolCallCount: params.toolCallCount,
        threshold,
      },
    });

    const promise = this.track(record.id, this.runSkillReview(record, params));
    return { status: 'scheduled', taskId: record.id, promise };
  }

  // 【補足】スキルレビューの本体。runSkillReviewByAgent（./skillReviewAgentPlanner.ts）でエージェントに
  // スキルファイルを作成・編集させる。confirmBeforePersist なら新規作成されたスキルを stageSkillDirs
  // （./pending-skills.ts）でユーザー確認待ちに退避し、record.metadata.pendingSkills に記録する。
  private async runSkillReview(
    record: MemoryTaskRecord,
    params: ScheduleSkillReviewParams,
  ): Promise<MemoryTaskRecord> {
    this.skillReviewInFlightByProject.set(params.projectRoot, record.id);

    try {
      // Memory-pressure gate — inside try so finally always cleans up
      // the skillReviewInFlightByProject entry.
      // メモリ逼迫のゲート — try の中なので、finally が必ず skillReviewInFlightByProject のエントリを片付ける。
      if (this.isUnderMemoryPressure(params.config)) {
        this.update(record, {
          status: 'skipped',
          progressText: 'Skipped: memory pressure too high.',
          metadata: { skippedReason: 'memory_pressure' },
        });
        debugLogger.warn('Skipping skill review: memory pressure too high.');
        return record;
      }

      // Snapshot existing skill dirs BEFORE the agent runs so staging can tell
      // newly-created skills from in-place edits of already-confirmed ones
      // (only new skills should enter the confirmation flow).
      // エージェント実行の「前」に既存のスキルディレクトリのスナップショットを取り、ステージング時に新規作成された
      // スキルと、確認済みスキルのその場編集とを区別できるようにする（確認フローに入るべきは新規スキルだけ）。
      const preExistingSkillDirs = params.confirmBeforePersist
        ? new Set(await listExistingSkillDirNames(params.projectRoot))
        : undefined;

      const result = await runSkillReviewByAgent({
        config: params.config!,
        projectRoot: params.projectRoot,
        history: params.history,
        maxTurns: params.maxTurns,
        timeoutMs: params.timeoutMs,
      });

      if (params.confirmBeforePersist && result.touchedSkillFiles.length > 0) {
        const pending = await stageSkillDirs(
          result.touchedSkillFiles,
          params.projectRoot,
          preExistingSkillDirs,
          record.id,
        );
        this.update(record, {
          status: 'completed',
          progressText:
            pending.length > 0
              ? `${pending.length} skill(s) awaiting review.`
              : (result.systemMessage ??
                'Managed skill review completed without durable changes.'),
          metadata: {
            touchedSkillFiles: result.touchedSkillFiles,
            ...(pending.length > 0 ? { pendingSkills: pending } : {}),
          },
        });
      } else {
        this.update(record, {
          status: 'completed',
          progressText:
            result.systemMessage ??
            'Managed skill review completed without durable changes.',
          metadata: { touchedSkillFiles: result.touchedSkillFiles },
        });
      }
    } catch (error) {
      this.update(record, {
        status: 'failed',
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    } finally {
      this.skillReviewInFlightByProject.delete(params.projectRoot);
    }
    return record;
  }

  // ─── Dream ────────────────────────────────────────────────────────────────────
  // （dream: メモリの整理統合）

  /**
   * Maybe schedule a managed auto-memory dream (consolidation).
   * Returns immediately if preconditions aren't met (time gate, session count,
   * lock, or duplicate).
   *
   * 日本語
   * 条件を満たせば、管理された自動メモリの dream（統合 consolidation）をスケジュールする。
   * 前提条件（時間ゲート、セッション数、ロック、重複）を満たさなければ即座に返る。
   *
   * 【補足】判定順（安価なものから順に）:
   * 1. 無効 / config 無し → disabled、メモリ逼迫 → memory_pressure
   * 2. メタデータ移行の候補が残っている（停滞していない場合）→ migration_pending
   * 3. 前回 dream と同じセッション → same_session、経過時間が minHours 未満 → min_hours
   * 4. セッション走査は 10 分に 1 回まで → scan_throttled。前回 dream 以降の他セッション数が
   *    minSessions 未満 → min_sessions
   * 5. 他プロセスのロックが有効 → locked、同じロックパスで実行中 → running
   * 6. タスクレコードを作り runDream() をバックグラウンドで開始
   * 呼び出し元: packages/core/src/core/client.ts、packages/cli/src/acp-integration/session/Session.ts。
   */
  async scheduleDream(
    params: ScheduleDreamParams,
  ): Promise<DreamScheduleResult> {
    // `params.config` is optional only because some test paths omit it;
    // production callers always pass it. Without a config the
    // fork-agent execution can't start (`runManagedAutoMemoryDream`
    // throws). Skip early so a missing-config call doesn't surface a
    // failed dream entry in the bg-tasks dialog.
    // `params.config` が省略可能なのは一部のテスト経路で省かれるからにすぎず、本番の呼び出し元は必ず渡す。
    // config が無いとフォークエージェントの実行を開始できない（`runManagedAutoMemoryDream` が例外を投げる）。
    // 早めにスキップして、config 欠如の呼び出しが bg-tasks ダイアログに失敗した dream として現れないようにする。
    if (!params.config || !params.config.getManagedAutoDreamEnabled()) {
      return { status: 'skipped', skippedReason: 'disabled' };
    }
    const owner = params.config.getProjectMemoryOwner?.();

    // Also skip dream under memory pressure — dream does its own
    // structuredClone of full history, and shouldn't add extra pressure
    // when the heap is already under hard/critical load.
    // メモリ逼迫時は dream もスキップする — dream は履歴全体を自前で structuredClone（ディープコピー）するので、
    // ヒープが既に hard/critical の負荷にあるときに余計な圧力を加えるべきではない。
    if (this.isUnderMemoryPressure(params.config)) {
      debugLogger.warn('Skipping dream: memory pressure too high.');
      return { status: 'skipped', skippedReason: 'memory_pressure' };
    }
    // A stalled migration (see MIGRATION_STALL_LIMIT) never drains its
    // candidates; do not let it suppress consolidation forever. The same holds
    // when the structured protocol is opted out — the migration is never
    // scheduled, so its candidates never drain and the stall counter never
    // advances. The enabled check comes first so a disabled feature does not
    // even pay for the candidate scan.
    // 停滞した移行（MIGRATION_STALL_LIMIT 参照）は候補を消化しきらないので、それに統合を永久に抑止させては
    // ならない。構造化プロトコルを無効にしている場合も同様 — 移行は決してスケジュールされないので、候補は
    // 消化されず停滞カウンタも進まない。有効性の確認を先に行い、無効な機能では候補走査のコストすら払わない。
    const projectMigrationStalled = this.isProjectMigrationStalled(
      params.projectRoot,
      owner,
    );
    if (
      params.config.getStructuredMemoryRecallEnabled() &&
      !projectMigrationStalled &&
      params.config.getMemoryRecallMode() !== 'structured' &&
      (
        await Promise.all(
          getProjectMetadataMigrationRoots(
            params.projectRoot,
            params.config.isTrustedFolder(),
            owner,
          ).map((root) =>
            scanMemoryMetadataMigrationCandidates(
              root,
              'project',
              undefined,
              owner,
            ),
          ),
        ).catch((error: unknown) => {
          // A root that cannot be scanned (a symlinked or unreadable
          // .qwen/memory, for instance) cannot be migrated either, so fail
          // open. Rejecting here would propagate before the task record and
          // telemetry exist, and because the stall counter only advances on a
          // completed run the gate would re-fire — and re-reject — on every
          // user turn for the life of the process.
          // 走査できないルート（例: シンボリックリンクや読めない .qwen/memory）は移行もできないので、
          // 開いた側に倒す（fail open: ゲートを通す）。ここで reject すると、タスクレコードやテレメトリが作られる前に
          // 伝播し、停滞カウンタは完了した実行でしか進まないので、プロセスが生きている間ユーザーのターンごとに
          // ゲートが再発火して再び reject することになる。
          debugLogger.warn(
            'Skipping dream migration gate: candidate scan failed.',
            error,
          );
          return [];
        })
      ).some((candidates) => candidates.length > 0)
    ) {
      return { status: 'skipped', skippedReason: 'migration_pending' };
    }

    const now = params.now ?? new Date();
    const minHours =
      params.minHoursBetweenDreams ?? DEFAULT_AUTO_DREAM_MIN_HOURS;
    const minSessions =
      params.minSessionsBetweenDreams ?? DEFAULT_AUTO_DREAM_MIN_SESSIONS;

    await ensureAutoMemoryScaffold(params.projectRoot, now, owner);
    const metadata = await readProjectMemoryMetadata(params.projectRoot, owner);

    if (metadata.lastDreamSessionId === params.sessionId) {
      return { status: 'skipped', skippedReason: 'same_session' };
    }

    const elapsedHours = hoursSince(metadata.lastDreamAt, now);
    if (elapsedHours !== null && elapsedHours < minHours) {
      return { status: 'skipped', skippedReason: 'min_hours' };
    }

    // Throttle the expensive session-count filesystem scan.
    // Return a distinct reason so callers can tell the difference between
    // "we know there aren't enough sessions" and "we haven't checked yet".
    // コストの高いセッション数のファイルシステム走査を間引く（throttle）。
    // 専用の理由を返し、呼び出し元が「セッションが足りないと分かっている」と「まだ確認していない」を区別できるようにする。
    const lastScan = this.dreamLastSessionScanAt.get(params.projectRoot) ?? 0;
    if (now.getTime() - lastScan < SESSION_SCAN_INTERVAL_MS) {
      return { status: 'skipped', skippedReason: 'scan_throttled' };
    }

    const lastDreamMs = metadata.lastDreamAt
      ? Date.parse(metadata.lastDreamAt)
      : 0;
    const sessionIds = await this.sessionScanner(
      params.projectRoot,
      lastDreamMs,
      params.sessionId,
    );
    // Record scan time only after we actually performed the filesystem scan.
    // 走査時刻は、実際にファイルシステムを走査した後にだけ記録する。
    this.dreamLastSessionScanAt.set(params.projectRoot, now.getTime());
    if (sessionIds.length < minSessions) {
      return { status: 'skipped', skippedReason: 'min_sessions' };
    }

    // If the previous dream's release failed (lockReleaseError surfaced
    // on the dialog), the lock file is still on disk and dreamLockExists()
    // would silently suppress every subsequent dream until next process
    // start. Force-clean it here so the same session recovers.
    // 前回の dream のロック解放が失敗していた（ダイアログに lockReleaseError が表示された）場合、ロックファイルは
    // まだディスクにあり、dreamLockExists() は次のプロセス起動まで以降の dream をすべて黙って抑止してしまう。
    // ここで強制的に掃除し、同じセッション内で回復させる。
    const lockPath = getAutoMemoryConsolidationLockPath(
      params.projectRoot,
      owner,
    );
    if (this.dreamLockReleaseFailed) {
      await fs
        .rm(lockPath, {
          force: true,
        })
        .catch(() => {
          // Best-effort recovery — if even the forced rm fails (truly
          // unrecoverable filesystem state), fall through and let the
          // existence check below report 'locked' as before.
          // ベストエフォートの回復 — 強制 rm さえ失敗した場合（本当に回復不能なファイルシステム状態）は、
          // そのまま進んで、下の存在確認に従来どおり 'locked' を報告させる。
        });
      this.dreamLockReleaseFailed = false;
    }
    if (await dreamLockExistsAt(lockPath)) {
      return { status: 'skipped', skippedReason: 'locked' };
    }

    // Deduplication — only one dream per projectRoot at a time
    // 重複排除 — 1 つの projectRoot（のロックパス）につき同時に 1 つの dream だけ
    const dedupeKey = `${DREAM_TASK_TYPE}:${lockPath}`;
    const existingId = this.dreamInFlightByKey.get(dedupeKey);
    if (existingId) {
      return {
        status: 'skipped',
        skippedReason: 'running',
        taskId: existingId,
      };
    }

    const record = makeTaskRecord(
      'dream',
      params.projectRoot,
      params.sessionId,
    );
    // Register the AbortController BEFORE storeWith. storeWith fires
    // a notify which can synchronously call cancelTask via subscribers
    // (e.g. a UI listener). If the controller isn't in
    // `dreamAbortControllers` by then, cancelTask falls into the
    // missing-controller defensive warn-and-return-false path and the
    // model gets a phantom failure on a brand-new dream. Registering
    // first means any reentrant cancel sees a complete state.
    // AbortController は storeWith より「前」に登録する。storeWith は通知を発火し、購読者（例: UI リスナー）経由で
    // 同期的に cancelTask が呼ばれうる。その時点でコントローラが `dreamAbortControllers` に無いと、cancelTask は
    // 「コントローラ欠如」の防御的な警告して false を返す経路に入り、モデルは作成直後の dream について
    // 実在しない失敗を受け取る。先に登録しておけば、再入的なキャンセルも完全な状態を見る。
    const abortController = new AbortController();
    this.dreamAbortControllers.set(record.id, abortController);
    this.dreamInFlightByKey.set(dedupeKey, record.id);
    this.storeWith(record, {
      status: 'running',
      // Set the initial progressText so the dialog's Progress section
      // has something to show during the in-flight window — fork-agent
      // execution exposes no per-turn callback today, so without this
      // the section stays empty until completion.
      // 初期の progressText を設定し、実行中にダイアログの Progress 欄に表示するものがあるようにする —
      // フォークエージェントの実行は現状ターンごとのコールバックを公開していないので、これが無いと
      // 完了までその欄は空のままになる。
      progressText: 'Scheduled managed auto-memory dream.',
      metadata: { sessionCount: sessionIds.length },
    });

    const promise = this.track(
      record.id,
      this.runDream(
        record,
        dedupeKey,
        params,
        now,
        abortController.signal,
        lockPath,
        owner,
      ),
    );

    return { status: 'scheduled', taskId: record.id, promise };
  }

  // 【補足】ユーザーレベル（全プロジェクト共通）メモリの dream をスケジュールする。プロジェクト用と違い、
  // セッション数ではなく user-dream.ts のメタデータ（pendingReason = 変更が溜まって統合が必要な理由）で判定し、
  // 前回成功から DEFAULT_USER_DREAM_MIN_HOURS、前回試行から DEFAULT_USER_DREAM_FAILURE_BACKOFF_HOURS
  // （失敗時のバックオフ）を空ける。ロックはユーザー用の別ファイル。
  // 呼び出し元: このファイル内の recordUserMutation()（ユーザーメモリが変更され pendingReason が立ったとき）。
  async scheduleUserDream(
    params: ScheduleUserDreamParams,
  ): Promise<UserDreamScheduleResult> {
    if (!params.config || !params.config.getManagedAutoDreamEnabled()) {
      return { status: 'skipped', skippedReason: 'disabled' };
    }
    if (this.isUnderMemoryPressure(params.config)) {
      return { status: 'skipped', skippedReason: 'memory_pressure' };
    }
    const userMigrationStalled =
      (this.migrationStallCountByDomain.get(
        `user:${getUserAutoMemoryRoot()}`,
      ) ?? 0) >= MIGRATION_STALL_LIMIT;
    if (
      // See the project gate above: an opted-out protocol never drains its
      // migration candidates, so it must not suppress consolidation either.
      // 上のプロジェクト用ゲート参照: 無効化されたプロトコルは移行候補を消化しないので、統合を抑止してもならない。
      params.config.getStructuredMemoryRecallEnabled() &&
      !userMigrationStalled &&
      params.config.getMemoryRecallMode() !== 'structured' &&
      (
        await scanMemoryMetadataMigrationCandidates(
          getUserAutoMemoryRoot(),
          'user',
        )
      ).length > 0
    ) {
      return { status: 'skipped', skippedReason: 'migration_pending' };
    }

    const now = params.now ?? new Date();
    const metadata = await readUserAutoMemoryMetadata(now);
    if (!metadata.pendingReason) {
      return { status: 'skipped', skippedReason: 'not_pending' };
    }
    const elapsed = hoursSince(metadata.lastDreamAt, now);
    if (elapsed !== null && elapsed < DEFAULT_USER_DREAM_MIN_HOURS) {
      return { status: 'skipped', skippedReason: 'min_hours' };
    }
    const attemptElapsed = hoursSince(metadata.lastAttemptAt, now);
    if (
      attemptElapsed !== null &&
      attemptElapsed < DEFAULT_USER_DREAM_FAILURE_BACKOFF_HOURS
    ) {
      return { status: 'skipped', skippedReason: 'failure_backoff' };
    }

    const lockPath = getUserAutoMemoryConsolidationLockPath();
    if (this.userDreamLockReleaseFailed) {
      await fs.rm(lockPath, { force: true }).catch(() => {});
      this.userDreamLockReleaseFailed = false;
    }
    if (await dreamLockExistsAt(lockPath)) {
      return { status: 'skipped', skippedReason: 'locked' };
    }

    const dedupeKey = USER_DREAM_TASK_TYPE;
    const existingId = this.dreamInFlightByKey.get(dedupeKey);
    if (existingId) {
      return {
        status: 'skipped',
        skippedReason: 'running',
        taskId: existingId,
      };
    }

    const record = makeTaskRecord('dream', getUserAutoMemoryRoot());
    const abortController = new AbortController();
    this.dreamAbortControllers.set(record.id, abortController);
    this.dreamInFlightByKey.set(dedupeKey, record.id);
    this.storeWith(record, {
      status: 'running',
      progressText: 'Scheduled global User Memory dream.',
      metadata: {
        scope: 'user',
        dirtyMutations: metadata.dirtyMutations,
        schedulingReason: metadata.pendingReason,
      },
    });

    const promise = this.track(
      record.id,
      this.runUserDream(record, dedupeKey, params, now, abortController.signal),
    );
    return { status: 'scheduled', taskId: record.id, promise };
  }

  /**
   * Look up a single task record by id. Used by `task_stop` and other
   * cross-cutting consumers that have a task id but no project root.
   *
   * 日本語
   * タスク ID で 1 件のタスクレコードを引く。`task_stop` など、タスク ID は持つがプロジェクトルートを持たない
   * 横断的な利用者が使う。
   */
  getTask(taskId: string): MemoryTaskRecord | undefined {
    return this.tasks.get(taskId);
  }

  /** Promote one staged skill (by dir name) for the given skill-review task. （指定したスキルレビュータスクで、ステージング中のスキル 1 件（ディレクトリ名で指定）を正式採用する。） */
  async acceptPendingSkillFromTask(
    taskId: string,
    skillName: string,
  ): Promise<void> {
    await this.resolvePendingSkill(taskId, skillName, 'accept');
  }

  /** Discard one staged skill (by dir name) for the given skill-review task. （指定したスキルレビュータスクで、ステージング中のスキル 1 件（ディレクトリ名で指定）を破棄する。） */
  async rejectPendingSkillFromTask(
    taskId: string,
    skillName: string,
  ): Promise<void> {
    await this.resolvePendingSkill(taskId, skillName, 'reject');
  }

  // 【補足】ステージング中のスキルを採用（accept）または破棄（reject）し、成功したら record.metadata.pendingSkills
  // から取り除く。失敗時は一覧に残したまま例外を再送出する（ユーザーが再試行できるように）。
  private async resolvePendingSkill(
    taskId: string,
    skillName: string,
    action: 'accept' | 'reject',
  ): Promise<void> {
    const record = this.tasks.get(taskId);
    if (!record) {
      debugLogger.warn(`Cannot resolve pending skill: no task ${taskId}.`);
      return;
    }
    const target = (
      (record.metadata?.['pendingSkills'] as PendingSkill[]) ?? []
    ).find((p) => p.name === skillName);
    if (!target) {
      debugLogger.warn(
        `Cannot resolve pending skill "${skillName}": not pending on task ${taskId}.`,
      );
      return;
    }
    try {
      if (action === 'accept') {
        await acceptPendingSkill(target);
      } else {
        await rejectPendingSkill(target);
      }
    } catch (error) {
      // Leave the skill in pendingSkills so the user can retry, and surface the
      // failure instead of silently dropping it.
      // ユーザーが再試行できるようスキルを pendingSkills に残し、黙って捨てずに失敗を表に出す。
      debugLogger.warn(
        `Failed to ${action} pending skill "${skillName}": ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      throw error;
    }
    // Re-read pendingSkills AFTER the await: concurrent Keep-all/Discard-all
    // calls each remove only their own entry. read+filter+update runs with no
    // intervening await, so it is atomic under the single-threaded event loop.
    // await の「後」で pendingSkills を読み直す: 同時に走る「すべて保持」/「すべて破棄」の呼び出しは、それぞれ自分の
    // エントリだけを取り除く。読み取り + filter + 更新の間に await を挟まないので、シングルスレッドのイベントループの
    // 下ではこれは原子的（atomic）になる。
    // 【補足】Java のようなマルチスレッドと違い、JS は await の位置以外で処理が割り込まれないためロック不要。
    const remaining = (
      (record.metadata?.['pendingSkills'] as PendingSkill[]) ?? []
    ).filter((p) => p.name !== skillName);
    this.update(record, { metadata: { pendingSkills: remaining } });
  }

  /**
   * Cancel a running dream or migration task. Aborts the fork agent (the
   * abort signal threads through `runForkedAgent`), marks the record
   * cancelled immediately so the UI reflects user intent, and lets the
   * existing `runDream` finally block release the consolidation lock
   * via the natural error propagation path.
   *
   * Returns true if a running task was aborted, false if the task is
   * unknown / already terminal / unsupported. Extract is short-lived and runs
   * synchronously through the request loop; cancelling it would
   * interfere with the user's own turn.
   *
   * 日本語
   * 実行中の dream または移行タスクをキャンセルする。フォークエージェントを中断し（中断シグナルは
   * `runForkedAgent` まで伝わる）、UI がユーザーの意図を反映するようレコードを即座に cancelled にし、
   * 統合ロックの解放は既存の `runDream` の finally ブロックに、自然なエラー伝播経路で任せる。
   *
   * 実行中のタスクを中断できたら true、タスクが不明・既に終端状態・非対応なら false を返す。抽出（extract）は
   * 短命でリクエストループを通じて同期的に走るので、それをキャンセルするとユーザー自身のターンに干渉してしまう。
   * 【補足】呼び出し元: packages/core/src/tools/task-stop.ts、packages/cli/src/ui/contexts/BackgroundTaskViewContext.tsx。
   */
  cancelTask(taskId: string): boolean {
    const record = this.tasks.get(taskId);
    if (!record) return false;
    if (record.taskType !== 'dream' && record.taskType !== 'migration') {
      return false;
    }
    if (record.status !== 'running') return false;

    // The AbortController is registered synchronously alongside the
    // status='running' transition in scheduleDream and only cleared in
    // runDream's finally block (which only runs after a terminal
    // status transition has already happened). So under normal flow
    // an entry that is `running` MUST have a controller. Treat the
    // missing-controller case as a contract violation: don't flip
    // status (a cancelled record without an aborted fork would leak
    // the consolidation lock until the agent finishes naturally) and
    // return false so the caller knows the abort didn't take. Log at
    // warn level so the inconsistency is observable in debug bundles
    // — silent failure here would leave a runaway dream burning tokens
    // with no signal to the user or to telemetry.
    //
    // 日本語
    // AbortController は scheduleDream で status='running' への遷移と同期的に登録され、runDream の finally ブロック
    // （終端状態への遷移が起きた後にしか走らない）でのみ消される。したがって通常の流れでは、`running` のエントリは
    // 必ずコントローラを持つ。コントローラ欠如は契約違反として扱う: 状態は反転しない（フォークが中断されないまま
    // cancelled になったレコードは、エージェントが自然に終わるまで統合ロックを漏らしてしまう）、そして false を
    // 返して呼び出し元に中断が効かなかったことを知らせる。warn レベルでログを出し、不整合をデバッグバンドルで
    // 観測できるようにする — ここで黙って失敗すると、ユーザーにもテレメトリにも何の兆候も無いまま、暴走した
    // dream がトークンを消費し続けることになる。
    const ac =
      record.taskType === 'dream'
        ? this.dreamAbortControllers.get(taskId)
        : this.migrationAbortControllers.get(taskId);
    if (!ac) {
      debugLogger.warn(
        `cancelTask: AbortController missing for running ${record.taskType} task ${taskId}; ` +
          `not flipping status. This indicates a logic bug — the controller ` +
          `should have been registered in scheduleDream and only cleared ` +
          `after a terminal status transition.`,
      );
      return false;
    }

    // Mark cancelled BEFORE aborting so the runDream catch path can
    // detect the user-cancel intent (signal.aborted + status already
    // 'cancelled') and avoid overwriting with a generic 'failed'.
    // 中断する「前」に cancelled にしておき、runDream の catch 経路がユーザーによるキャンセルの意図
    // （signal.aborted かつ状態が既に 'cancelled'）を検出して、汎用の 'failed' で上書きしないようにする。
    this.update(record, {
      status: 'cancelled',
      progressText: 'Cancelled by user.',
    });
    ac.abort();
    return true;
  }

  // 【補足】実行中・走査中のメタデータ移行をすべて中断する（呼び出し元: packages/core/src/core/client.ts の requestShutdown()）。
  // `[...map]` でコピーしてから回すのは、ループ中に Map が変更されても安全にするため。
  cancelMigrations(): void {
    for (const [taskId, controller] of [...this.migrationAbortControllers]) {
      // A scan-phase reservation (registered before its task record exists)
      // makes cancelTask return false; abort its controller directly.
      // 走査段階の予約（タスクレコードが作られる前に登録されたもの）では cancelTask が false を返すので、
      // そのコントローラを直接中断する。
      if (!this.cancelTask(taskId)) {
        controller.abort();
      }
    }
  }

  // 【補足】プロジェクト dream の本体。手順:
  // 1. ロックファイルを排他的に作成（既にあれば EEXIST → skipped(locked)）
  // 2. runManagedAutoMemoryDream（./dream.ts）でフォークエージェントにメモリを統合させる
  // 3. キャンセルされていなければ completed にしてから、次回判定用のメタデータ（lastDreamAt 等）を書く
  // 4. finally でロックを解放（失敗したら dreamLockReleaseFailed を立てて次回強制掃除）
  // 5. 外側の catch でユーザーキャンセルなら cancelled のまま、それ以外は failed にしてテレメトリ送信
  private async runDream(
    record: MemoryTaskRecord,
    dedupeKey: string,
    params: ScheduleDreamParams,
    now: Date,
    abortSignal: AbortSignal,
    lockPath: string,
    owner?: ProjectMemoryOwner,
  ): Promise<MemoryTaskRecord> {
    const dreamStartMs = Date.now();
    try {
      try {
        await acquireDreamLock(lockPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
          this.update(record, {
            status: 'skipped',
            progressText:
              'Skipped managed auto-memory dream: consolidation lock already exists.',
            metadata: { skippedReason: 'locked' },
          });
          return record;
        }
        throw error;
      }

      try {
        const result = await runManagedAutoMemoryDream(
          params.projectRoot,
          now,
          params.config,
          abortSignal,
          { projectMemoryOwner: owner },
        );
        // Defense-in-depth: runForkedAgent maps cancelled fork-agents
        // to a resolved `{status: 'cancelled'}` rather than a rejection.
        // dreamAgentPlanner now rethrows that case so the catch path
        // below handles it, but if anything in the call chain ever
        // forgets to propagate, this guard prevents the success path
        // from clobbering the user-cancelled record with 'completed'
        // and bumping dream metadata for an aborted run.
        // 多層防御: runForkedAgent はキャンセルされたフォークエージェントを reject ではなく、解決済みの
        // `{status: 'cancelled'}` に対応付ける。dreamAgentPlanner は現在そのケースを再送出して下の catch 経路に
        // 処理させるが、呼び出しチェーンのどこかが伝播を忘れた場合でも、このガードが成功経路によってユーザーが
        // キャンセルしたレコードを 'completed' で上書きしたり、中断された実行の dream メタデータを更新したりするのを防ぐ。
        if (abortSignal.aborted) {
          return record;
        }

        // Atomic-from-cancel sequence: flip status='completed' BEFORE
        // any scheduler-gating metadata write. Once status is no
        // longer 'running', cancelTask refuses, so the writeFile that
        // follows can't race a flip-to-cancelled. The cancel-raced-
        // status-update branch below covers the remaining window
        // (cancel landed between the pre-update check and the
        // synchronous update).
        // キャンセルに対して原子的な手順: スケジューラの判定に使うメタデータを書く「前」に status='completed' にする。
        // 状態が 'running' でなくなれば cancelTask は拒否するので、続く writeFile が cancelled への反転と競合することは
        // ない。残る隙間（事前確認と同期的な更新の間にキャンセルが来た場合）は、下の「キャンセルが状態更新と競合した」
        // 分岐が扱う。
        this.update(record, {
          status: 'completed',
          progressText:
            result.systemMessage ?? 'Managed auto-memory dream completed.',
          metadata: {
            touchedTopics: result.touchedTopics,
            createdEntries: result.createdEntries,
            updatedEntries: result.updatedEntries,
            deletedEntries: result.deletedEntries,
            dedupedEntries: result.dedupedEntries,
            splitEntries: result.splitEntries,
            keywordBackfilled: result.keywordBackfilled,
            lastDreamAt: now.toISOString(),
          },
        });
        if (abortSignal.aborted) {
          // Defense-in-depth: unreachable today (no `await` between
          // the pre-update check and the synchronous update above,
          // so JS's single-threaded execution prevents
          // `signal.aborted` from transitioning between them — a
          // cancelTask landing inside the storeWith notify would
          // already have flipped status, and our update would have
          // raced ahead of it to 'completed'). Kept against a future
          // refactor that introduces an `await` between the two
          // checks. Preserves the touched-topic metadata on the
          // restored cancelled record so the user can still tell
          // memory files were modified before the abort took.
          // 多層防御: 現状は到達不能（上の事前確認と同期的な更新の間に `await` が無いので、JS のシングルスレッド実行
          // により `signal.aborted` がその間で変化することはない — storeWith の通知内で cancelTask が来たなら既に
          // 状態は反転しており、こちらの更新はそれより先に 'completed' へ進んでいたはず）。将来のリファクタリングで
          // 2 つの確認の間に `await` が入る場合に備えて残している。復元した cancelled レコードにも変更トピックの
          // メタデータを保持し、中断が効く前にメモリファイルが変更されたことをユーザーが分かるようにする。
          this.update(record, {
            status: 'cancelled',
            progressText: 'Cancelled after memory changes.',
            metadata: {
              touchedTopics: result.touchedTopics,
              createdEntries: result.createdEntries,
              updatedEntries: result.updatedEntries,
              deletedEntries: result.deletedEntries,
              dedupedEntries: result.dedupedEntries,
              splitEntries: result.splitEntries,
              keywordBackfilled: result.keywordBackfilled,
            },
          });
          return record;
        }
        // Status is now 'completed'; cancelTask will refuse from
        // here on out. Safe to write scheduler-gating metadata
        // without a race window.
        //
        // Wrap the read/write in a try/catch — pre-PR `bumpMetadata`
        // in dream.ts swallowed errors as best-effort; without this
        // wrap a transient ENOENT / EPERM on the metadata file would
        // propagate to the outer catch and overwrite a
        // legitimately-completed dream with `'failed'`. The dream
        // already did its work (touched files are on disk and
        // visible). Trade-off: the next dream cycle won't see a
        // bumped lastDreamAt and may re-fire — same trade as the
        // original best-effort behavior.
        //
        // 日本語
        // 状態は 'completed' になったので、ここから先 cancelTask は拒否する。競合の隙間なしに
        // スケジューラ判定用のメタデータを書いてよい。
        //
        // 読み書きを try/catch で包む — この PR 以前は dream.ts の `bumpMetadata` がベストエフォートとして例外を
        // 握りつぶしていた。包まないと、メタデータファイルでの一時的な ENOENT / EPERM が外側の catch まで伝播し、
        // 正当に完了した dream を `'failed'` で上書きしてしまう。dream は既に仕事を終えている（変更したファイルは
        // ディスク上にあり見える）。トレードオフ: 次の dream サイクルは更新された lastDreamAt を見られず、再発火する
        // かもしれない — 元のベストエフォート動作と同じトレードオフ。
        // 【補足】既存の lastDreamAt の方が新しければ上書きしない（時刻が後退しないように）。
        try {
          await updateProjectMemoryMetadata(
            params.projectRoot,
            now,
            (metadata) => {
              const iso = now.toISOString();
              if (metadata.lastDreamAt && metadata.lastDreamAt > iso) return;
              metadata.lastDreamAt = iso;
              metadata.lastDreamSessionId = params.sessionId;
              metadata.lastDreamTouchedTopics = result.touchedTopics;
              metadata.lastDreamStatus =
                result.touchedTopics.length > 0 ? 'updated' : 'noop';
              metadata.recentSessionIdsSinceDream = [];
            },
            owner,
          );
        } catch (metaError) {
          const message =
            metaError instanceof Error ? metaError.message : String(metaError);
          debugLogger.warn(
            `Failed to persist dream gating metadata for ${record.id}: ${message}`,
          );
          this.update(record, {
            metadata: { metadataWriteError: message },
          });
        }
      } finally {
        // Lock release errors are logged AND surfaced on the record's
        // metadata so the user can see why subsequent dreams may be
        // skipped as 'locked'. If releasing throws (e.g., EPERM on
        // Windows, ENOENT race), letting it propagate to the outer
        // catch would overwrite a successfully-completed dream with
        // 'failed'. The on-disk lock will be cleaned up on the next
        // session start via the staleness sweep, so swallowing the
        // error here doesn't risk a permanently-stuck lock.
        // ロック解放のエラーはログに出し、かつレコードのメタデータにも表示して、以降の dream が 'locked' で
        // スキップされうる理由をユーザーが分かるようにする。解放が例外を投げた場合（例: Windows の EPERM、
        // ENOENT の競合）、それを外側の catch へ伝播させると正常完了した dream を 'failed' で上書きしてしまう。
        // ディスク上のロックは次回セッション開始時の古いロック掃除で片付くので、ここで例外を握りつぶしても
        // ロックが永久に詰まる危険はない。
        try {
          await releaseDreamLock(lockPath);
        } catch (lockError) {
          const message =
            lockError instanceof Error ? lockError.message : String(lockError);
          debugLogger.warn(
            `Failed to release dream lock for task ${record.id}: ${message}. ` +
              `Next scheduleDream() will force-clean the leaked lock.`,
          );
          this.dreamLockReleaseFailed = true;
          this.update(record, {
            metadata: { lockReleaseError: message },
          });
        }
      }
    } catch (error) {
      // User-cancel path: cancelTask already aborted the signal AND
      // marked the record cancelled. The fork agent throws an abort
      // error which lands here; don't overwrite with 'failed'.
      // ユーザーキャンセルの経路: cancelTask が既にシグナルを中断し、かつレコードを cancelled にしている。
      // フォークエージェントは中断エラーを投げてここに来るので、'failed' で上書きしない。
      if (abortSignal.aborted && record.status === 'cancelled') {
        if (params.config) {
          logMemoryDream(
            params.config,
            new MemoryDreamEvent({
              trigger: 'auto',
              status: 'cancelled',
              deduped_entries: 0,
              touched_topics: [],
              // Real elapsed time the cancelled dream consumed before
              // the user stopped it — without this, latency histograms
              // / p95 metrics would silently treat cancelled dreams as
              // 0ms and skew toward the success path.
              // キャンセルされた dream がユーザーに止められるまでに実際に消費した経過時間 — これが無いと、
              // レイテンシのヒストグラムや p95 指標がキャンセルされた dream を黙って 0ms として扱い、成功経路側に偏る。
              duration_ms: Date.now() - dreamStartMs,
            }),
          );
        }
        return record;
      }
      this.update(record, {
        status: 'failed',
        error: error instanceof Error ? error.message : String(error),
      });
      if (params.config) {
        logMemoryDream(
          params.config,
          new MemoryDreamEvent({
            trigger: 'auto',
            status: 'failed',
            deduped_entries: 0,
            touched_topics: [],
            duration_ms: Date.now() - dreamStartMs,
          }),
        );
      }
    } finally {
      this.dreamInFlightByKey.delete(dedupeKey);
      this.dreamAbortControllers.delete(record.id);
    }
    return record;
  }

  // 【補足】ユーザーレベルのメモリが変更されたことを記録し（user-dream.ts の recordUserAutoMemoryMutation）、
  // 統合が必要と判定されれば（pendingReason）ユーザー dream をスケジュールする。失敗は警告ログのみで握りつぶす。
  // 呼び出し元: このファイルの scheduleExtract() / runExtract() / forget() / forgetMatches()。
  async recordUserMutation(
    projectRoot: string,
    config: Config,
    now = new Date(),
  ): Promise<void> {
    try {
      const state = await recordUserAutoMemoryMutation(now);
      if (state.metadata.pendingReason) {
        await this.scheduleUserDream({ projectRoot, config, now });
      }
    } catch (error) {
      debugLogger.warn('Failed to update User Dream state:', error);
    }
  }

  // 【補足】ユーザー dream の本体。グローバルロックを取得 → 実行中マーク（開始時点の未統合変更数 dirtyAtStart を記録）
  // → runManagedUserAutoMemoryDream（./user-dream.ts）→ 完了メタデータ書き込み。失敗・キャンセル時は
  // failUserAutoMemoryDream で再試行の間隔制御（バックオフ）用の状態を書く。finally でロックを解放する。
  private async runUserDream(
    record: MemoryTaskRecord,
    dedupeKey: string,
    params: ScheduleUserDreamParams,
    now: Date,
    abortSignal: AbortSignal,
  ): Promise<MemoryTaskRecord> {
    const startedAt = Date.now();
    let lockAcquired = false;
    let dirtyAtStart = 0;
    try {
      try {
        await acquireUserDreamLock();
        lockAcquired = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
          this.update(record, {
            status: 'skipped',
            progressText: 'Skipped User Memory dream: global lock exists.',
            metadata: { skippedReason: 'locked' },
          });
          return record;
        }
        throw error;
      }

      const runningMetadata = await markUserAutoMemoryDreamRunning(now);
      dirtyAtStart = runningMetadata.dirtyMutations;
      const result = await runManagedUserAutoMemoryDream(
        params.projectRoot,
        params.config!,
        abortSignal,
      );
      if (abortSignal.aborted) {
        throw new Error('User Memory dream cancelled.');
      }

      this.update(record, {
        status: 'completed',
        progressText:
          result.systemMessage ?? 'Global User Memory dream completed.',
        metadata: {
          scope: 'user',
          touchedTopics: result.touchedTopics,
          createdEntries: result.createdEntries,
          updatedEntries: result.updatedEntries,
          deletedEntries: result.deletedEntries,
          dedupedEntries: result.dedupedEntries,
          splitEntries: result.splitEntries,
          keywordBackfilled: result.keywordBackfilled,
        },
      });
      logMemoryDream(
        params.config!,
        new MemoryDreamEvent({
          trigger: 'auto',
          scope: 'user',
          status: result.touchedTopics.length > 0 ? 'updated' : 'noop',
          created_entries: result.createdEntries,
          updated_entries: result.updatedEntries,
          deleted_entries: result.deletedEntries,
          deduped_entries: result.dedupedEntries,
          split_entries: result.splitEntries,
          keyword_backfilled: result.keywordBackfilled,
          dirty_mutations: dirtyAtStart,
          scheduling_reason: runningMetadata.pendingReason,
          touched_topics: result.touchedTopics,
          duration_ms: Date.now() - startedAt,
        }),
      );
      try {
        const metadata = await completeUserAutoMemoryDream(
          dirtyAtStart,
          result,
          now,
        );
        this.update(record, {
          metadata: {
            dirtyMutations: metadata.dirtyMutations,
            userDreamStatus: metadata.status,
            pendingReason: metadata.pendingReason,
            lastDreamAt: metadata.lastDreamAt,
          },
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        debugLogger.warn('Failed to persist User Dream metadata:', error);
        this.update(record, { metadata: { metadataWriteError: message } });
        await failUserAutoMemoryDream('failed', now).catch(
          (metadataError: unknown) => {
            debugLogger.warn(
              'Failed to persist User Dream retry throttle:',
              metadataError,
            );
          },
        );
      }
    } catch (error) {
      const cancelled = abortSignal.aborted && record.status === 'cancelled';
      if (!cancelled) {
        this.update(record, {
          status: 'failed',
          error: error instanceof Error ? error.message : String(error),
        });
      }
      await failUserAutoMemoryDream(
        cancelled ? 'cancelled' : 'failed',
        now,
      ).catch((metadataError: unknown) => {
        debugLogger.warn(
          'Failed to persist failed User Dream state:',
          metadataError,
        );
      });
      if (params.config) {
        logMemoryDream(
          params.config,
          new MemoryDreamEvent({
            trigger: 'auto',
            scope: 'user',
            dirty_mutations: dirtyAtStart,
            scheduling_reason:
              typeof record.metadata?.['schedulingReason'] === 'string'
                ? record.metadata['schedulingReason']
                : undefined,
            status: cancelled ? 'cancelled' : 'failed',
            deduped_entries: 0,
            touched_topics: [],
            duration_ms: Date.now() - startedAt,
          }),
        );
      }
    } finally {
      if (lockAcquired) {
        try {
          await releaseUserDreamLock();
        } catch (error) {
          this.userDreamLockReleaseFailed = true;
          const message =
            error instanceof Error ? error.message : String(error);
          this.update(record, { metadata: { lockReleaseError: message } });
        }
      }
      this.dreamInFlightByKey.delete(dedupeKey);
      this.dreamAbortControllers.delete(record.id);
    }
    return record;
  }

  // ─── Recall ───────────────────────────────────────────────────────────────────
  // （リコール: 関連メモリの想起）

  /** Select and format relevant memory for the given query. （指定クエリに関連するメモリを選び、プロンプト用に整形する。） */
  // 【補足】実処理は ./recall.ts の resolveRelevantAutoMemoryPromptForQuery。このマネージャーが持つ
  // 文書キャッシュ（recallDocumentCache）を渡して、毎回のファイル走査を省く。
  // 呼び出し元: packages/core/src/core/client.ts（ユーザーのクエリに応じたメモリ注入）。
  recall(
    projectRoot: string,
    query: string,
    options: ResolveRelevantAutoMemoryPromptOptions = {},
  ): Promise<RelevantAutoMemoryPromptResult> {
    return resolveRelevantAutoMemoryPromptForQuery(projectRoot, query, {
      ...options,
      documentCache: this.recallDocumentCache,
    });
  }

  // 【補足】以下のメソッド群は「どのメモリ本文がいまの会話履歴に入っているか」の追跡用。
  // キーは memoryRef（メモリ文書の参照）、値はその本文の版（ファイルの mtimeMs）または被覆範囲。
  // 主な利用者: ./recall.ts、packages/core/src/tools/search-memory.ts、packages/core/src/core/client.ts、
  // packages/core/src/services/memoryPressureMonitor.ts。
  // 内部の Map をそのまま返すので、呼び出し側の変更はこのマネージャーの状態に直接反映される。
  getBodyPresentVersionsInHistory(): Map<string, number> {
    return this.bodyPresentVersionsInHistory;
  }

  getBodyCoverageInHistory(): Map<string, MemoryBodyCoverage> {
    return this.bodyCoverageInHistory;
  }

  // 【補足】履歴から追い出されたメモリ本文の記録を削除する。版（mtimeMs）が一致するものだけ消す。
  // 呼び出し元: packages/core/src/core/client.ts、packages/core/src/services/memoryPressureMonitor.ts（履歴の削減時）。
  markMemoryBodiesEvictedFromHistory(
    bodies: ReadonlyArray<{ memoryRef: string; mtimeMs: number }>,
  ): void {
    for (const { memoryRef, mtimeMs } of bodies) {
      const coverage = this.bodyCoverageInHistory.get(memoryRef);
      const evicted =
        coverage?.version === mtimeMs ||
        this.bodyPresentVersionsInHistory.get(memoryRef) === mtimeMs;
      if (coverage?.version === mtimeMs) {
        this.bodyCoverageInHistory.delete(memoryRef);
      }
      if (this.bodyPresentVersionsInHistory.get(memoryRef) === mtimeMs) {
        this.bodyPresentVersionsInHistory.delete(memoryRef);
      }
      // The evicted body is no longer in history, so the per-turn
      // exhaustion claim for it no longer holds either — a re-fetch must be
      // allowed to load it again.
      // 追い出された本文はもう履歴に無いので、それについての「このターンでは取得済み（使い切り）」という主張も
      // 成り立たない — 再取得で再び読み込めるようにしなければならない。
      if (evicted) {
        this.exhaustedBodyRefsInCurrentTurn.delete(memoryRef);
      }
    }
  }

  markAllMemoryBodiesEvictedFromHistory(): void {
    this.bodyPresentVersionsInHistory.clear();
    this.bodyCoverageInHistory.clear();
    this.resetExhaustedBodyRefsForCurrentTurn();
  }

  // 【補足】restore は履歴の置き換え時（client.ts の setHistory 等）に、新しい履歴に含まれる本文の一覧で状態を
  // 作り直す（被覆情報もクリア）。reconcile は版の記録だけを作り直す。
  restoreMemoryBodiesPresentInHistory(
    bodies: ReadonlyArray<{ memoryRef: string; mtimeMs: number }>,
  ): void {
    this.bodyCoverageInHistory.clear();
    this.reconcileMemoryBodiesPresentInHistory(bodies);
  }

  reconcileMemoryBodiesPresentInHistory(
    bodies: ReadonlyArray<{ memoryRef: string; mtimeMs: number }>,
  ): void {
    this.bodyPresentVersionsInHistory.clear();
    for (const { memoryRef, mtimeMs } of bodies) {
      this.bodyPresentVersionsInHistory.set(memoryRef, mtimeMs);
    }
  }

  getExhaustedBodyRefsForCurrentTurn(): Set<string> {
    return this.exhaustedBodyRefsInCurrentTurn;
  }

  // 【補足】同一ターン内で同じ search_memory 要求（signature）が重複実行されないよう「予約」する。
  // 初回なら true、既に予約済みなら false。release で予約を解除、reset でターン単位の状態を全消去する。
  claimSearchMemoryRequestForCurrentTurn(signature: string): boolean {
    if (this.searchMemoryRequestsInCurrentTurn.has(signature)) return false;
    this.searchMemoryRequestsInCurrentTurn.add(signature);
    return true;
  }

  releaseSearchMemoryRequestForCurrentTurn(signature: string): void {
    this.searchMemoryRequestsInCurrentTurn.delete(signature);
  }

  resetExhaustedBodyRefsForCurrentTurn(): void {
    this.exhaustedBodyRefsInCurrentTurn.clear();
    this.searchMemoryRequestsInCurrentTurn.clear();
  }

  // 【補足】新しいセッション開始時に、本文の追跡状態と文書キャッシュをすべて消す（client.ts から呼ばれる）。
  resetMemoryBodyStateForSession(): void {
    this.bodyPresentVersionsInHistory.clear();
    this.bodyCoverageInHistory.clear();
    this.recallDocumentCache.clear();
    this.resetExhaustedBodyRefsForCurrentTurn();
  }

  // ─── Forget ───────────────────────────────────────────────────────────────────
  // （フォーゲット: メモリの削除）
  // 【補足】forget は 2 段階: ① selectForgetCandidates で候補を選ぶ（ユーザー確認用）→ ② forgetMatches で削除。
  // forget() は両方を 1 回で行う簡易版。ユーザーレベルのメモリを消した場合は recordUserMutation で dream 判定に反映する。

  /** Select candidate memory entries matching the given query (step 1 of forget). （クエリに一致する削除候補のメモリエントリを選ぶ（forget の手順 1）。） */
  selectForgetCandidates(
    projectRoot: string,
    query: string,
    options: {
      config?: Config;
      limit?: number;
      abortSignal?: AbortSignal;
      scope?: AutoMemoryStorageScope;
    } = {},
  ): Promise<AutoMemoryForgetSelectionResult> {
    return selectManagedAutoMemoryForgetCandidates(projectRoot, query, options);
  }

  /** Remove the selected memory entries (step 2 of forget). （選ばれたメモリエントリを削除する（forget の手順 2）。） */
  async forgetMatches(
    projectRoot: string,
    matches: AutoMemoryForgetMatch[],
    now?: Date,
    options: { config?: Config; abortSignal?: AbortSignal } = {},
  ): Promise<AutoMemoryForgetResult> {
    const result = await forgetManagedAutoMemoryMatches(
      projectRoot,
      matches,
      now,
      {
        abortSignal: options.abortSignal,
        projectMemoryOwner: options.config?.getProjectMemoryOwner?.(),
        trustedProject: options.config?.isTrustedFolder?.(),
      },
    );
    if (result.touchedScopes.includes('user') && options.config) {
      await this.recordUserMutation(
        projectRoot,
        options.config,
        now ?? new Date(),
      );
    }
    return result;
  }

  /** Convenience: select + remove in a single call. （簡易版: 選択と削除を 1 回の呼び出しで行う。呼び出し元: packages/core/src/tools/manage-memory.ts） */
  async forget(
    projectRoot: string,
    query: string,
    options: {
      config?: Config;
      abortSignal?: AbortSignal;
      scope?: AutoMemoryStorageScope;
    } = {},
    now?: Date,
  ): Promise<AutoMemoryForgetResult> {
    const result = await forgetManagedAutoMemoryEntries(
      projectRoot,
      query,
      options,
      now,
    );
    if (result.touchedScopes.includes('user') && options.config) {
      await this.recordUserMutation(
        projectRoot,
        options.config,
        now ?? new Date(),
      );
    }
    return result;
  }

  // ─── Status ───────────────────────────────────────────────────────────────────
  // （ステータス）

  /** Return a full status snapshot for the given project's memory. （指定プロジェクトのメモリの状態スナップショット全体を返す。実処理は ./status.ts。） */
  getStatus(projectRoot: string, owner?: ProjectMemoryOwner) {
    return getManagedAutoMemoryStatus(projectRoot, this, owner);
  }

  // ─── Dream utilities ──────────────────────────────────────────────────────────
  // （dream 関連のユーティリティ）

  /**
   * Record that a manual dream run has completed for the given session.
   * Call this from the dreamCommand's onComplete callback.
   *
   * 日本語
   * 指定セッションで手動の dream 実行が完了したことを記録する。
   * dreamCommand の onComplete コールバックから呼ぶこと。
   */
  writeDreamManualRun(
    projectRoot: string,
    sessionId: string,
    now?: Date,
    owner?: ProjectMemoryOwner,
  ): Promise<void> {
    return writeDreamManualRunToMetadata(projectRoot, sessionId, now, owner);
  }

  /**
   * Run a manual `/dream` through the runtime-managed path: the forked dream
   * agent plus the `.dream-operations.json` apply and index rebuild. The
   * prompt-submission variant cannot work in structured recall mode — the
   * structured session prompt forbids the main model from touching
   * managed-memory paths with the file tools the consolidation task needs.
   * Takes the same consolidation lock the scheduled path does so a manual
   * run never writes concurrently with a background dream.
   *
   * 日本語
   * 手動の `/dream` を、ランタイムが管理する経路で実行する: フォークされた dream エージェントに加え、
   * `.dream-operations.json` の適用とインデックス再構築まで行う。プロンプト投入方式では構造化リコールモードで
   * 動作できない — 構造化セッションのプロンプトは、統合タスクに必要なファイルツールでメインモデルが
   * 管理メモリのパスに触れることを禁じているからである。スケジュール経路と同じ統合ロックを取るので、
   * 手動実行がバックグラウンドの dream と同時に書き込むことはない。
   * 【補足】他の dream が実行中なら、例外ではなく「スキップした」旨の systemMessage を持つ結果を返す。
   */
  async runManualDream(
    projectRoot: string,
    config: Config,
    sessionId: string,
    now = new Date(),
    abortSignal?: AbortSignal,
  ): Promise<AutoMemoryDreamResult> {
    abortSignal?.throwIfAborted();
    const owner = config.getProjectMemoryOwner?.();
    const lockPath = getAutoMemoryConsolidationLockPath(projectRoot, owner);
    await ensureAutoMemoryScaffold(projectRoot, now, owner);
    const alreadyRunning: AutoMemoryDreamResult = {
      touchedTopics: [],
      createdEntries: 0,
      updatedEntries: 0,
      deletedEntries: 0,
      dedupedEntries: 0,
      splitEntries: 0,
      keywordBackfilled: 0,
      systemMessage:
        'Managed auto-memory dream skipped: another dream is already running.',
    };
    // If our own previous release failed, the leaked lock holds this
    // process's live PID with a fresh mtime, so neither the liveness sweep
    // nor the staleness window can clear it — and the scheduled path's
    // force-clean is unreachable right after a manual run (its same_session
    // / min_hours gates return first). Force-clean it here, mirroring
    // scheduleDream: best-effort, and only when the leak is ours, so a lock
    // held by a genuinely running dream still reports 'already running'.
    // 自分の前回のロック解放が失敗していた場合、漏れたロックはこのプロセスの生きた PID と新しい mtime を持つので、
    // 生存確認による掃除でも古さの判定でも消せない — しかも手動実行の直後はスケジュール経路の強制掃除にも到達しない
    // （その same_session / min_hours ゲートが先に return する）。scheduleDream と同様にここで強制掃除する:
    // ベストエフォートで、かつ漏れが自分のものである場合だけ。本当に実行中の dream が持つロックなら
    // 引き続き「既に実行中」と報告される。
    if (this.dreamLockReleaseFailed) {
      await fs.rm(lockPath, { force: true }).catch(() => {
        // Best-effort recovery — fall through to the existence check.
        // ベストエフォートの回復 — そのまま存在確認へ進む。
      });
      this.dreamLockReleaseFailed = false;
    }
    // Mirror scheduleDream's sweep: acquireDreamLock creates with 'wx', so
    // it fails on ANY existing lock — including one orphaned by a crashed
    // CLI. Sweep by holder liveness first or that lock blocks /dream for
    // the whole session; the EEXIST branch below stays as the race backstop.
    // scheduleDream の掃除と同様にする: acquireDreamLock は 'wx' で作成するので、既存のロックがあれば「何であれ」
    // 失敗する — クラッシュした CLI が残した孤児ロックも含めて。先に保持者の生存で掃除しないと、そのロックが
    // セッション中ずっと /dream を妨げる。下の EEXIST 分岐は競合時の最後の砦として残す。
    if (await dreamLockExistsAt(lockPath)) {
      return alreadyRunning;
    }
    try {
      await acquireDreamLock(lockPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        return alreadyRunning;
      }
      throw error;
    }
    try {
      return await runManagedAutoMemoryDream(
        projectRoot,
        now,
        config,
        abortSignal,
        {
          trigger: 'manual',
          recordMetadata: true,
          sessionId,
          projectMemoryOwner: owner,
          // The manual gate in dream.ts cannot read the stall counter itself;
          // without this it would keep refusing /dream for the life of the
          // process once the migration gave up, while telling the user a
          // migration is pending.
          // dream.ts の手動ゲートは停滞カウンタを自分で読めない。これが無いと、移行が諦められた後も、
          // ユーザーには「移行が保留中」と伝えながらプロセスが生きている間ずっと /dream を拒否し続けてしまう。
          migrationStalled: this.isProjectMigrationStalled(projectRoot, owner),
        },
      );
    } finally {
      // Mirror runDream's guarded release: letting a release failure
      // propagate would overwrite a successful result, and the flag lets the
      // next scheduleDream force-clean the leaked lock instead of reporting
      // 'locked' until the staleness window expires.
      // runDream の保護された解放と同様にする: 解放の失敗を伝播させると成功した結果を上書きしてしまう。
      // フラグを立てておけば、古さの期限が切れるまで 'locked' を報告し続けるのではなく、次の scheduleDream が
      // 漏れたロックを強制掃除する。
      try {
        await releaseDreamLock(lockPath);
      } catch (error) {
        this.dreamLockReleaseFailed = true;
        const message = error instanceof Error ? error.message : String(error);
        debugLogger.warn(
          `Failed to release dream lock after a manual dream: ${message}. ` +
            `Next scheduleDream() will force-clean the leaked lock.`,
        );
      }
    }
  }

  /**
   * Build the consolidation task prompt used by the dream slash command.
   * Returns a prompt string describing what the agent should do.
   *
   * 日本語
   * dream スラッシュコマンドが使う統合タスクのプロンプトを組み立てる。
   * エージェントが何をすべきかを記述したプロンプト文字列を返す。
   */
  buildConsolidationPrompt(memoryRoot: string, transcriptDir: string): string {
    return buildConsolidationTaskPrompt(memoryRoot, transcriptDir);
  }

  // ─── Test helpers ─────────────────────────────────────────────────────────────
  // （テスト用ヘルパー）

  /** Reset all extract scheduling state. Call from afterEach in tests. （抽出のスケジューリング状態をすべてリセットする。テストの afterEach から呼ぶ。） */
  // 【補足】activeExtracts / extractQueued は static なので、テスト間で状態が漏れないよう明示的に消す必要がある。
  resetExtractStateForTests(): void {
    MemoryManager.activeExtracts.clear();
    MemoryManager.extractQueued.clear();
    this.extractCadence.clear();
    this.extractFlushRuns.clear();
    // Bump (never re-zero) the discard epoch: a run that started before the
    // reset holds the old value and would otherwise pass the guard and re-arm
    // an id this helper just cleared.
    // 破棄エポックは増やす（決して 0 に戻さない）: リセット前に開始した実行は古い値を持っており、そうしないと
    // ガードを通過して、このヘルパーが今消した ID を再武装してしまう。
    this.cadenceDiscardEpoch += 1;
  }

  /** Reset all dream scheduling state. （dream のスケジューリング状態をすべてリセットする。） */
  resetDreamStateForTests(): void {
    this.dreamInFlightByKey.clear();
    this.dreamLastSessionScanAt.clear();
  }
}

/**
 * Application-wide singleton. In a fully wired application Config creates its
 * own MemoryManager accessible via `config.getMemoryManager()`.
 *
 * 日本語
 * アプリケーション全体のシングルトン。完全に組み上がったアプリケーションでは、Config が自前の MemoryManager を
 * 生成し、`config.getMemoryManager()` でアクセスできる。
 * 【補足】packages/core/src・packages/cli/src の本番コードからは参照されていない（テスト以外では未使用）。
 */
export const globalMemoryManager = new MemoryManager();
