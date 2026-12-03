/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Per-request Attachment type definitions.
 *
 * Attachment is a discriminated union type representing all categories of
 * context that can be dynamically injected into the LLM request on every
 * turn. Attachments are persisted with the conversation so a resumed or
 * forked session can reproduce the original provider prefix.
 *
 * Architecture:
 *   getAttachments() → Attachment[]
 *   normalizeAttachmentForAPI() → UserMessage[]
 *   inject into conversationMessages before streamProviderRequest()
 *
 * 日本語
 * @fileoverview リクエストごとの添付（Attachment）の型定義。
 *
 * Attachment は、毎ターン LLM リクエストに動的に注入されうるあらゆる種類のコンテキストを表す
 * 判別共用体（discriminated union）型である。添付は会話と一緒に永続化されるので、
 * 再開・フォークしたセッションでも元のプロバイダー向けプレフィックスを再現できる。
 *
 * 全体構成:
 *   getAttachments() → Attachment[]
 *   normalizeAttachmentForAPI() → UserMessage[]
 *   streamProviderRequest() の前に conversationMessages へ注入
 *
 */

// 【補足】このファイルの役割: 添付パイプラインの中心となる型（Attachment ユニオン、AttachmentMessage、
// ジェネレーターに渡す可変コンテキスト AttachmentToolUseContext、読み取り専用の外部参照
// AttachmentExternalContext）を定義し、models/ 配下の各添付クラスをまとめて再エクスポートする。
// 主な利用元: attachments/get-attachments.ts（生成）, attachments/generators/*（各ジェネレーター）,
// attachments/transcript-state.ts（復元）, attachments/normalize.ts（API 用変換）。
// 下の import type と export の組は、型としては使いつつ値（クラス）としても外部へ公開するためのもの
// （`import type` は型情報専用で実行時には消える。verbatimModuleSyntax 下では値の再エクスポートを別に書く必要がある）。

import type { FileStateCache } from '../utils/fileStateCache.js';
import type { TranscriptAttachment } from '../protocol/transcript/message.js';
import type { SubagentActivityItem } from '../agents/types.js';
import type { PendingHookOutput } from '../hooks/types.js';
import type { PermissionMode } from '../permissions/manager/decision/index.js';
import type { ScopedMemoryIndexFileState } from '../memory/memory-index.js';
import type { RuleFileState } from '../utils/memoryDiscovery.js';
import type { ReadResourceResult } from '@modelcontextprotocol/client';
import type { Resource } from '@modelcontextprotocol/client';
import type {
  AgentMentionAttachment,
  PeerMentionAttachment,
  AgentListingDeltaAttachment,
  TeamContextAttachment,
} from './models/agent-attachments.js';
export {
  AgentMentionAttachment,
  PeerMentionAttachment,
  AgentListingDeltaAttachment,
  TeamContextAttachment,
} from './models/agent-attachments.js';
import type {
  AutoModeAttachment,
  AutoModeExitAttachment,
} from './models/auto-mode-attachments.js';
export {
  AutoModeAttachment,
  AutoModeExitAttachment,
} from './models/auto-mode-attachments.js';
import type { QueuedCommandAttachment } from './models/command-attachments.js';
export { QueuedCommandAttachment } from './models/command-attachments.js';
import type { EnvironmentAttachment } from './models/environment-attachment.js';
export { EnvironmentAttachment } from './models/environment-attachment.js';
import type { SessionContextAttachment } from './models/session-context-attachment.js';
export { SessionContextAttachment } from './models/session-context-attachment.js';
import type {
  FileAttachment,
  ImageFileAttachment,
  InvalidImageFileAttachment,
  AlreadyReadFileAttachment,
  CompactFileReferenceAttachment,
  PDFReferenceAttachment,
  PDFFileAttachment,
  EditedTextFileAttachment,
  EditedImageFileAttachment,
  DirectoryAttachment,
} from './models/file-attachments.js';
export {
  FileAttachment,
  ImageFileAttachment,
  InvalidImageFileAttachment,
  AlreadyReadFileAttachment,
  CompactFileReferenceAttachment,
  PDFReferenceAttachment,
  PDFFileAttachment,
  EditedTextFileAttachment,
  EditedImageFileAttachment,
  DirectoryAttachment,
} from './models/file-attachments.js';
import type { GoalStateAttachment } from './models/goal-attachments.js';
export { GoalStateAttachment } from './models/goal-attachments.js';
import type {
  TurnBudgetGuidanceAttachment,
  TurnBudgetExhaustedAttachment,
  RemainingTurnsAttachment,
  AdditionalTurnsAttachment,
} from './models/turn-attachments.js';
export {
  TurnBudgetGuidanceAttachment,
  TurnBudgetExhaustedAttachment,
  RemainingTurnsAttachment,
  AdditionalTurnsAttachment,
} from './models/turn-attachments.js';
import type {
  HookOutputAttachment,
  HookBlockingErrorAttachment,
  HookNonBlockingErrorAttachment,
  HookErrorDuringExecutionAttachment,
  HookSuccessAttachment,
  HookCancelledAttachment,
  HookStoppedContinuationAttachment,
  HookSystemMessageAttachment,
  HookPermissionDecisionAttachment,
} from './models/hook-attachments.js';
export {
  HookOutputAttachment,
  HookBlockingErrorAttachment,
  HookNonBlockingErrorAttachment,
  HookErrorDuringExecutionAttachment,
  HookSuccessAttachment,
  HookCancelledAttachment,
  HookStoppedContinuationAttachment,
  HookSystemMessageAttachment,
  HookPermissionDecisionAttachment,
} from './models/hook-attachments.js';
import type {
  McpInstructionsDeltaAttachment,
  McpLazyToolsDeltaAttachment,
  McpResourceAttachment,
} from './models/mcp-attachments.js';
export {
  McpInstructionsDeltaAttachment,
  McpLazyToolsDeltaAttachment,
  McpResourceAttachment,
} from './models/mcp-attachments.js';
import type {
  RelevantMemoriesAttachment,
  CurrentSessionMemoryAttachment,
} from './models/memory-attachments.js';
export {
  RelevantMemoriesAttachment,
  CurrentSessionMemoryAttachment,
} from './models/memory-attachments.js';
import type {
  PlanFileReferenceAttachment,
  PlanModeAttachment,
  PlanModeReentryAttachment,
  PlanModeExitAttachment,
  VerifyPlanReminderAttachment,
} from './models/plan-attachments.js';
export {
  PlanFileReferenceAttachment,
  PlanModeAttachment,
  PlanModeReentryAttachment,
  PlanModeExitAttachment,
  VerifyPlanReminderAttachment,
} from './models/plan-attachments.js';
import type { PostCompactRestoredFilesAttachment } from './models/restore-attachments.js';
export { PostCompactRestoredFilesAttachment } from './models/restore-attachments.js';
import type {
  SkillListingAttachment,
  InvokedSkillsAttachment,
} from './models/skill-attachments.js';
export {
  SkillListingAttachment,
  InvokedSkillsAttachment,
} from './models/skill-attachments.js';
import type {
  DateChangeAttachment,
  CriticalSystemReminderAttachment,
  StreamInterruptionAttachment,
  TokenUsageAttachment,
  CompactionReminderAttachment,
} from './models/system-attachments.js';
export {
  DateChangeAttachment,
  CriticalSystemReminderAttachment,
  StreamInterruptionAttachment,
  TokenUsageAttachment,
  CompactionReminderAttachment,
} from './models/system-attachments.js';
import type {
  TaskReminderAttachment,
  TodoReminderAttachment,
} from './models/task-attachments.js';
export {
  TaskReminderAttachment,
  TodoReminderAttachment,
} from './models/task-attachments.js';
import type {
  WorkflowKeywordRequestAttachment,
  UltraEffortEnterAttachment,
  UltraEffortExitAttachment,
} from './models/workflow-attachments.js';
export {
  WorkflowKeywordRequestAttachment,
  UltraEffortEnterAttachment,
  UltraEffortExitAttachment,
} from './models/workflow-attachments.js';

// 【補足】キーの再マッピング（`as` 句付きマップ型）で、T のプロパティのうち関数型のものを never にして除外する。
// 結果は「メソッドを除いたデータフィールドだけの型」で、トランスクリプト保存用のプレーンな JSON の形を表す
// （Java でいえば DTO だけを取り出すイメージ）。transcript-conversion.ts の fromTranscript() の引数型に使われる。
/** Public data members of an attachment, without its prototype methods. （添付のパブリックなデータメンバー。プロトタイプ上のメソッドは含まない） */
export type AttachmentData<T> = {
  [K in keyof T as T[K] extends (...args: never[]) => unknown
    ? never
    : K]: T[K];
};

/**
 * Sub-union of all hook attachment types (for precise type narrowing).
 *
 * 日本語
 * フック関連の添付型すべてを集めた部分ユニオン（型を正確に絞り込むため）。
 * 【補足】HookOutputAttachment はここに含まれず、Attachment ユニオンに個別に入っている。
 */
export type HookAttachment =
  | HookBlockingErrorAttachment
  | HookNonBlockingErrorAttachment
  | HookErrorDuringExecutionAttachment
  | HookSuccessAttachment
  | HookCancelledAttachment
  | HookStoppedContinuationAttachment
  | HookSystemMessageAttachment
  | HookPermissionDecisionAttachment;

/** A single subagent's current state and activity. （1 つのサブエージェントの現在の状態と最近の活動。team_context 添付の生成に使われる） */
export interface SubagentProgressEntry {
  agentName: string;
  state?: string;
  result?: string;
  recentActivity: SubagentActivityItem[];
  color?: string;
}

// ============================================================================
// Attachment union type
// （添付のユニオン型）
// ============================================================================

/**
 * Discriminated union of all attachment types.
 * New attachment types must extend BaseAttachment, join this union, and be
 * registered for restoration in transcript-conversion.ts.
 *
 * 日本語
 * すべての添付型の判別共用体（discriminated union）。
 * 新しい添付型は BaseAttachment を継承し、このユニオンに加え、さらに
 * transcript-conversion.ts の復元用対応表に登録しなければならない。
 *
 * 【補足】各クラスは文字列リテラル型の `type` プロパティ（判別子）を持つ。`switch (attachment.type)` で
 * 分岐すると、TypeScript が各 case 内で具体的なクラス型へ自動的に絞り込む（Java のパターンマッチ付き
 * sealed interface に近い）。以下のコメントはカテゴリの区切り:
 * ファイルと内容 / メモリ / スキル / モードと状態 / システム / キューとコマンド / タスクとエージェント /
 * システム差分（MCP） / フック出力 / エージェント群（swarm） / 圧縮後の復元。
 */
export type Attachment =
  // ── File & Content ──
  // ── ファイルと内容 ──
  | FileAttachment
  | ImageFileAttachment
  | InvalidImageFileAttachment
  | AlreadyReadFileAttachment
  | CompactFileReferenceAttachment
  | PDFReferenceAttachment
  | PDFFileAttachment
  | EditedTextFileAttachment
  | EditedImageFileAttachment
  | DirectoryAttachment
  // ── Memory system ──
  // ── メモリシステム ──
  | RelevantMemoriesAttachment
  | CurrentSessionMemoryAttachment
  | PlanFileReferenceAttachment
  // ── Skills ──
  // ── スキル ──
  | SkillListingAttachment
  | InvokedSkillsAttachment
  // ── Mode & State ──
  // ── モードと状態 ──
  | PlanModeAttachment
  | PlanModeReentryAttachment
  | PlanModeExitAttachment
  | GoalStateAttachment
  | TurnBudgetGuidanceAttachment
  | TurnBudgetExhaustedAttachment
  | RemainingTurnsAttachment
  | AdditionalTurnsAttachment
  | AutoModeAttachment
  | AutoModeExitAttachment
  | VerifyPlanReminderAttachment
  // ── System & State ──
  // ── システムと状態 ──
  | EnvironmentAttachment
  | SessionContextAttachment
  | DateChangeAttachment
  | CriticalSystemReminderAttachment
  | StreamInterruptionAttachment
  | WorkflowKeywordRequestAttachment
  | UltraEffortEnterAttachment
  | UltraEffortExitAttachment
  | TokenUsageAttachment
  | CompactionReminderAttachment
  // ── Queue & Commands ──
  // ── キューとコマンド ──
  | QueuedCommandAttachment
  // ── Task & Agent ──
  // ── タスクとエージェント ──
  | TaskReminderAttachment
  | TodoReminderAttachment
  | AgentMentionAttachment
  | PeerMentionAttachment
  | AgentListingDeltaAttachment
  // ── System Deltas ──
  // ── システム差分（MCP） ──
  | McpInstructionsDeltaAttachment
  | McpLazyToolsDeltaAttachment
  | McpResourceAttachment
  // ── Hook outputs ──
  // ── フック出力 ──
  | HookOutputAttachment
  | HookAttachment
  // ── Agent swarms ──
  // ── エージェント群（swarm） ──
  | TeamContextAttachment
  // ── Post-compact restore ──
  // ── 圧縮後の復元 ──
  | PostCompactRestoredFilesAttachment;

// ============================================================================
// AttachmentMessage — transcript-level container
// （AttachmentMessage — トランスクリプト上の入れ物）
// ============================================================================

/**
 * AttachmentMessage wraps attachment data with uuid and timestamp for the
 * message transcript. It is the unit yielded by getAttachmentMessages().
 *
 * Note: Persisted to disk through the session transcript writer handle.
 *
 * 日本語
 * AttachmentMessage は、添付データに uuid とタイムスタンプを付けてメッセージのトランスクリプト用に
 * 包んだもの。getAttachmentMessages() が生成（yield）する単位である。
 *
 * 注意: セッションのトランスクリプト書き込みハンドルを通してディスクに永続化される。
 */
export interface AttachmentMessage {
  type: 'attachment';
  attachment: TranscriptAttachment;
  uuid: string; // crypto.randomUUID() （で生成した一意 ID）
  timestamp: string; // ISO 8601 （形式の日時文字列）
  /** Retained session prefix; shared with runtime transcript messages. （圧縮後も保持されるセッションのプレフィックス部分であることを示す。実行時のトランスクリプトメッセージと共通のフラグ） */
  isCompactionPrefix?: boolean;
}

// ============================================================================
// ToolUseContext — dependency injection for attachment generators
// （ToolUseContext — 添付ジェネレーターへの依存性注入）
// ============================================================================

/**
 * Context passed to all attachment generators.
 *
 * Provides access to shared state needed for deduplication, file tracking,
 * and agent identity. This is the main dependency injection surface for
 * the attachment pipeline.
 *
 * 日本語
 * すべての添付ジェネレーターに渡されるコンテキスト。
 *
 * 重複排除、ファイル追跡、エージェントの識別に必要な共有状態へのアクセスを提供する。
 * 添付パイプラインにおける主要な依存性注入（DI）の窓口である。
 *
 * 【補足】セッション（またはサブエージェント）ごとに 1 つ作られ、ターンをまたいで書き換えられる
 * 長寿命の可変オブジェクト。生成は attachments/get-attachments.ts の初期化処理（seenSessionStartHookOutputs: new Set() 等）。
 * 再開時は transcript-state.ts の restoreAttachmentTranscriptState() で中身を再構築する。
 * 「announced*」「sent*」系の集合は「既にモデルへ告知した内容」を覚えておき、次ターンは差分だけ送るために使う。
 */
export interface AttachmentToolUseContext {
  /** Tool baselines are separate from the attachment diff cache below. （ツール（Read/Edit/Write）用の読み込みベースライン。下の添付差分用キャッシュとは別物） */
  fileReadState: FileStateCache;
  /**
   * LRU cache tracking files already read into LLM context.
   * Used for deduplication (already_read_file) and change detection
   * (edited_text_file / edited_image_file).
   *
   * 日本語
   * LLM のコンテキストへ既に読み込んだファイルを追跡する LRU キャッシュ。
   * 重複排除（already_read_file）と変更検知（edited_text_file / edited_image_file）に使う。
   */
  readFileState: FileStateCache;

  /**
   * Current agent identifier. Used for per-agent skill tracking and
   * queued command routing.
   *
   * 日本語
   * 現在のエージェント識別子。エージェントごとのスキル追跡と、キューに積まれたコマンドの振り分けに使う。
   */
  agentId?: string;

  /**
   * True when this context belongs to the top-level QueryEngine session
   * (i.e. the main agent, not a sub-agent). Used to distinguish the main
   * agent from sub-agents when computing `isSubAgent` on plan attachments,
   * since the main agent also carries a non-empty `agentId` (its sessionId).
   *
   * 日本語
   * このコンテキストがトップレベルの QueryEngine セッション（つまりサブエージェントではなくメインエージェント）
   * に属する場合に true。メインエージェントも空でない `agentId`（セッション ID）を持つため、
   * プラン系添付の `isSubAgent` を計算するときにメインとサブを区別する目的で使う。
   * 【注意: 実装との差異】harness パッケージ内に QueryEngine というクラスは見当たらない（旧名称の名残と思われる）【推測】。
   */
  isMainAgent?: boolean;

  /** Current working directory. Used for display path computation. （カレントディレクトリ。表示用パスの計算に使う） */
  cwd: string;

  /**
   * The rules and trusted directories the attachment channel checks paths
   * against.
   *
   * An `@` reference reads a file without being a tool call: there is no
   * toolUseId and nothing to prompt about, so it cannot go through
   * `checkPermission`. It consults the rules directly instead, which is what
   * makes a user's `Read(...)` deny apply to attachments too. Absent, the
   * guard derives the same context live from the `permission` module below.
   *
   * 日本語
   * 添付チャネルがパスを照合するルールと信頼済みディレクトリ。
   *
   * `@` 参照はツール呼び出しではないのにファイルを読む。toolUseId も無く確認を求める対象も無いので、
   * `checkPermission` を通せない。代わりにルールを直接参照する。これにより、ユーザーの `Read(...)`
   * 拒否ルールが添付にも適用される。未設定なら、ガードは下の `permission` モジュールから同じコンテキストを
   * その場で導出する（attachments/path-permission.ts の pathPermissionContextOf()）。
   * 【補足】`import('...').Type` はインライン型インポート構文で、ファイル先頭に import を書かずに型だけ参照できる。
   */
  permissionPaths?: import('../tools/tool-checkers/checker-reasons.js').PathPermissionContext;

  /**
   * The session's permission module, threaded so attachment generators can
   * read the live mode and honor the deny-rule guard. Undefined until the
   * host threads it in.
   *
   * 日本語
   * セッションの権限モジュール。添付ジェネレーターが現在の権限モードを読み、拒否ルールのガードを
   * 守れるように受け渡される。ホストが設定するまでは undefined。
   */
  permission?: import('../permissions/manager/session-permission-manager.js').SessionPermissionManager;

  /**
   * Config reference threaded alongside `permission` for attachment
   * generators that need session state. Undefined until the host threads it
   * in.
   *
   * 日本語
   * セッション状態を必要とする添付ジェネレーターのために、`permission` と並んで受け渡される Config への参照。
   * ホストが設定するまでは undefined。
   */
  config?: import('../config/config.js').Config;

  /**
   * Set of nested memory file paths already loaded in this session.
   * Persists across LRU eviction to prevent AGENTS.md re-injection.
   * Also used by getRelevantMemoriesAttachments() for delta detection.
   *
   * 日本語
   * このセッションで既に読み込んだ、ネストされたメモリファイル（サブディレクトリの AGENTS.md 等）のパス集合。
   * LRU キャッシュから追い出されても保持され、AGENTS.md の再注入を防ぐ。
   * getRelevantMemoriesAttachments() の差分検出にも使われる。
   */
  loadedNestedMemoryPaths: Set<string>;

  /**
   * Per-agent skill tracking: maps agentId → Set of already-sent skill names.
   * Used to implement delta logic (only send new/changed skills).
   *
   * 日本語
   * エージェントごとのスキル追跡: agentId → 送信済みスキル名の集合。
   * 差分ロジック（新規・変更されたスキルだけを送る）の実装に使う。
   */
  sentSkillNames: Map<string, Set<string>>;

  /**
   * Per-agent fingerprint of the last skill listing actually injected.
   * Hot reloads clear `sentSkillNames` so the next turn can resend, but most
   * reload triggers (settings edits, trust changes, plugin reloads) leave the
   * listing unchanged — re-injecting it would only add noise to the context.
   *
   * 日本語
   * 実際に注入した直近のスキル一覧の、エージェントごとのフィンガープリント。
   * ホットリロードは次ターンで再送できるよう `sentSkillNames` をクリアするが、多くのリロード契機
   * （設定編集、信頼状態の変更、プラグイン再読み込み）では一覧自体は変わらない。
   * それを再注入してもコンテキストにノイズが増えるだけなので、指紋が同じなら送らない。
   */
  sentSkillListingFingerprints?: Map<string, string>;

  /**
   * Most recent local date observed by getDateChangeAttachments() when no
   * stable startup date is available. Normal session deduplication uses the
   * model-visible message history.
   *
   * 日本語
   * 安定した起動日付が得られないときに、getDateChangeAttachments() が最後に観測したローカル日付。
   * 通常のセッションでの重複排除は、モデルから見えるメッセージ履歴を使って行う。
   */
  lastDateSeen?: string;

  // ── Delta tracking fields ──
  // ── 差分追跡用フィールド ──

  /**
   * Whether seedStaticMemoryPaths() has run the first-turn seed.
   * Reset to false after compaction so the seed re-runs.
   *
   * 日本語
   * seedStaticMemoryPaths() が初回ターンの初期投入（seed）を実行済みかどうか。
   * 圧縮後は false に戻し、初期投入をやり直させる。
   */
  isFirstTurnSeedDone?: boolean;

  /**
   * Absolute path to the current session's plan file, kept in sync by
   * QueryEngine via two mechanisms:
   *   - human-turn boundary (submitMessage): covers the normal case
   *   - PermissionModeChanged listener: covers mid-turn entry via enter_plan_mode
   *
   * Used by getPlanModeInterTurnAttachment() so inter-turn reminders include
   * the plan file path without needing PlanStateManager.
   * Undefined until plan mode is first entered.
   *
   * 日本語
   * 現在のセッションのプランファイルの絶対パス。QueryEngine が 2 つの仕組みで同期する:
   *   - 人間のターン境界（submitMessage）: 通常のケースをカバー
   *   - PermissionModeChanged リスナー: ターン途中で enter_plan_mode により入った場合をカバー
   *
   * getPlanModeInterTurnAttachment() が使い、ターン間のリマインダーに PlanStateManager を介さず
   * プランファイルのパスを含められるようにする。プランモードに初めて入るまでは undefined。
   */
  currentPlanFilePath?: string;

  /**
   * One-shot flag set by QueryEngine's PermissionModeChanged listener when the
   * mode transitions into PLAN mid-turn (e.g. enter_plan_mode tool executes).
   *
   * Consumed (read + reset) by getPlanModeInterTurnAttachment(): the first
   * inter-turn injection after entering plan mode emits a 'full' reminder
   * instead of 'sparse', so the model receives the complete 5-phase workflow
   * instructions in the same turn it entered plan mode.
   *
   * Reset to false after consumption; never set by human-turn boundary sync.
   *
   * 日本語
   * ターン途中でモードが PLAN に遷移した（例: enter_plan_mode ツールの実行）ときに、
   * QueryEngine の PermissionModeChanged リスナーが立てる一度きりのフラグ。
   *
   * getPlanModeInterTurnAttachment() が消費（読んでリセット）する。プランモードに入った直後の
   * 最初のターン間注入では 'sparse' ではなく 'full' のリマインダーを出し、モデルがプランモードに
   * 入ったその同じターンで 5 フェーズのワークフロー全体の指示を受け取れるようにする。
   *
   * 消費後に false に戻す。人間のターン境界での同期では決して立てない。
   */
  planModeJustEntered?: boolean;

  /**
   * One-shot flag set by the PermissionModeChanged listener (QueryEngine and TUI
   * orchestrator) when the mode transitions OUT of PLAN mid-turn.
   *
   * Causes the next inter-turn injection to emit a plan_mode_exit attachment
   * so the model immediately knows it can proceed without waiting for the next
   * human turn. The flag is also consumed by the inter-turn path to disarm the
   * planStateManager exit flag, preventing a duplicate injection on the next turn.
   *
   * 日本語
   * ターン途中でモードが PLAN から抜けたときに、PermissionModeChanged リスナー
   * （QueryEngine と TUI オーケストレーター）が立てる一度きりのフラグ。
   *
   * 次のターン間注入で plan_mode_exit 添付を出させ、モデルが次の人間のターンを待たずに
   * すぐ作業を進めてよいと分かるようにする。このフラグはターン間の経路でも消費され、
   * planStateManager 側の終了フラグを解除して、次ターンでの重複注入を防ぐ。
   */
  planModeJustExited?: boolean;

  /**
   * One-shot flag set at the start of each inter-turn injection and cleared at
   * human-turn boundaries. Prevents the sparse plan_mode reminder from firing
   * more than once per assistant turn (i.e., once per round of tool calls).
   *
   * 日本語
   * 各ターン間注入の開始時に立て、人間のターン境界でクリアする一度きりのフラグ。
   * 簡易版（sparse）の plan_mode リマインダーが、アシスタントの 1 ターン
   * （つまりツール呼び出しの 1 ラウンド）につき 2 回以上出ないようにする。
   */
  interTurnSparseEmittedThisTurn?: boolean;

  /**
   * SHA-1 hash of the last emitted subagent progress list.
   * Used by getTeamContextAttachment() to detect changes.
   *
   * 日本語
   * 最後に出力したサブエージェント進捗リストの SHA-1 ハッシュ。
   * getTeamContextAttachment() が変更検出に使う。
   */
  lastSubagentHash?: string;

  /**
   * Set of MCP server names whose instructions have already been announced
   * (emitted as mcp_instructions_delta attachments). Used by
   * getMcpInstructionsDeltaAttachments() to compute added/removed delta.
   *
   * Should be reset after compaction to force re-announcement.
   *
   * 日本語
   * インストラクション（instructions）を既に告知済み（mcp_instructions_delta 添付として出力済み）の
   * MCP サーバー名の集合。getMcpInstructionsDeltaAttachments() が追加・削除の差分計算に使う。
   *
   * 圧縮後は、再告知を強制するためにリセットすべきである。
   */
  announcedMcpInstructionServers: Set<string>;

  /**
   * Qualified MCP tool names already announced through
   * `mcp_lazy_tools_delta` attachments. The lazy reminder generator diffs the
   * current catalog against it and stays silent when nothing changed.
   *
   * Reset after compaction so the full catalog is announced again.
   *
   * 日本語
   * `mcp_lazy_tools_delta` 添付で既に告知した、修飾名付き MCP ツール名の集合。
   * 遅延（lazy）リマインダーのジェネレーターは現在のカタログとこれを比較し、変化が無ければ何も出さない。
   *
   * 圧縮後はリセットし、カタログ全体を再度告知する。
   */
  announcedLazyMcpTools: Set<string>;

  /**
   * Set of agent type names that have been announced to the model via a
   * prior agent_listing_delta attachment. Used by
   * getAgentListingDeltaAttachments() to compute added/removed delta.
   *
   * Should be reset after compaction so the full list is re-announced with
   * isInitial=true
   * call in compactConversation()).
   *
   * 日本語
   * 以前の agent_listing_delta 添付でモデルに告知済みのエージェント種別名の集合。
   * getAgentListingDeltaAttachments() が追加・削除の差分計算に使う。
   *
   * 圧縮後はリセットし、全一覧を isInitial=true で再告知させるべきである。
   * 【注意: 実装との差異】原文の末尾「call in compactConversation()).」は文が途中で切れており、
   * 対応する開き括弧も無い。また harness 内に compactConversation() という関数は見当たらない
   * （圧縮後の処理は compression-v2/ 配下にある）。
   */
  announcedAgentTypes: Set<string>;

  /** Last announced descriptions, used to re-announce Full/Lean changes. （最後に告知したエージェント説明文。Full/Lean 表示の切り替え時に再告知するために使う） */
  announcedAgentDescriptions?: Map<string, string>;

  /** SessionStart hook payloads already present in restored transcript history. （復元したトランスクリプト履歴に既に含まれる SessionStart フックのペイロード（の指紋）） */
  seenSessionStartHookOutputs: Set<string>;

  // ── Event queues (populated externally, drained by generators) ──
  // ── イベントキュー（外部から積まれ、ジェネレーターが取り出して空にする） ──

  /**
   * Hook outputs queued for injection.
   * Populated by QueryEngine when hook fireBefore/fireAfter returns additionalContext.
   * Drained synchronously by drainHookOutputAttachments() each turn.
   *
   * 日本語
   * 注入待ちのフック出力のキュー。
   * フックの fireBefore/fireAfter が additionalContext を返したときに QueryEngine が積む。
   * 毎ターン drainHookOutputAttachments()（attachments/generators/hook-generators.ts）が同期的に取り出す。
   */
  pendingHookOutputs: PendingHookOutput[];

  /**
   * Prebuilt hook attachments queued for the attachment pipeline.
   * Populated by hook call sites via hookResultsToAttachments() or direct
   * attachment producers, then drained by drainHookOutputAttachments().
   * Provider visibility is determined by normalizeAttachmentForAPI() for each
   * attachment type.
   *
   * 日本語
   * 添付パイプライン向けにキューに積まれた、構築済みのフック添付。
   * フックの呼び出し箇所が hookResultsToAttachments()（hooks/hookAttachmentHelpers.ts）または
   * 直接添付を作る処理で積み、drainHookOutputAttachments() が取り出す。
   * プロバイダーに見せるかどうかは、添付の種類ごとに normalizeAttachmentForAPI() によって決まる
   * （【補足】実際には normalize.ts が各添付クラスの toUserMessages() に委譲している）。
   */
  pendingHookAttachments: HookAttachment[];

  /**
   * Files to restore after context compaction.
   * Set to an array by QueryEngine after compression completes.
   * Drained (one-shot) by drainPostCompactRestoreAttachments() on the next turn.
   * null = no pending restoration; [] = restoration was triggered but no files found.
   *
   * 日本語
   * コンテキスト圧縮後に復元するファイル。
   * 圧縮完了後に QueryEngine が配列を設定する。
   * 次のターンで drainPostCompactRestoreAttachments() が（一度だけ）取り出す。
   * null = 保留中の復元なし、[] = 復元は起動されたが対象ファイルが無かった。
   */
  postCompactCandidates: PostCompactRestoredFilesAttachment['files'] | null;

  /**
   * Plan file reference attachment to inject after context compaction.
   * Set by QueryEngine's onCompressionCompleted when there is an approved plan.
   * Drained (one-shot) by drainPostCompactPlanAttachment() on the next turn.
   *
   * 日本語
   * コンテキスト圧縮後に注入するプランファイル参照の添付。
   * 承認済みのプランがあるときに QueryEngine の onCompressionCompleted が設定する。
   * 次のターンで drainPostCompactPlanAttachment() が（一度だけ）取り出す。
   */
  postCompactPlanAttachment?: PlanFileReferenceAttachment | null;

  /**
   * Delta attachment messages (agent listing, MCP instructions, plan mode, etc.)
   * deferred when compaction fires mid tool-call (hasPendingToolTail=true).
   * Drained (one-shot) by drainPendingPostCompactDeltaAttachments() on the
   * inter-turn pass after the tool_result arrives.
   *
   * 日本語
   * ツール呼び出しの途中で圧縮が走った（hasPendingToolTail=true）ために後回しにされた差分添付
   * （エージェント一覧、MCP インストラクション、プランモードなど）。
   * tool_result が届いた後のターン間処理で drainPendingPostCompactDeltaAttachments() が（一度だけ）取り出す。
   * 【補足】tool_use と tool_result の間に別メッセージを挟むとプロバイダーの API 制約に反するため、遅延させている【推測】。
   */
  pendingPostCompactDeltaAttachments?: Attachment[] | null;

  /**
   * Last known todo list, preserved across context compression.
   *
   * After compaction, write_todos tool_use blocks fall outside the retained
   * history window, so the message-scan in deriveTodoCounts() finds nothing
   * and returns currentTodos=[]. finalizePostCompact() populates this field
   * by scanning workingHistory (pre-compression) before discarding it.
   * getTodoReminderAttachments() uses this as a fallback when the scan is empty.
   *
   * 日本語
   * 最後に把握していた TODO リスト。コンテキスト圧縮をまたいで保持される。
   *
   * 圧縮後は write_todos の tool_use ブロックが保持される履歴の範囲外になるため、
   * deriveTodoCounts() のメッセージ走査では何も見つからず currentTodos=[] を返してしまう。
   * finalizePostCompact() が、破棄する前の（圧縮前の）workingHistory を走査してこのフィールドを埋める。
   * getTodoReminderAttachments() は走査結果が空のときにこれをフォールバックとして使う。
   */
  lastKnownTodos?: Array<import('../tools/tools.js').Todo>;
}

// ============================================================================
// AttachmentExternalContext — external system references for generators
// （AttachmentExternalContext — ジェネレーター向けの外部システム参照）
// ============================================================================

/**
 * External system references passed to getAttachments() / getAttachmentMessages()
 * on each turn. These are read-only snapshots of runtime state from outside the
 * attachment pipeline (Config, CompressionPipeline, AgentRegistry, etc.).
 *
 * Kept separate from AttachmentToolUseContext (the mutable long-lived bag) to
 * avoid baking external system dependencies into the context lifecycle.
 *
 * 日本語
 * 毎ターン getAttachments() / getAttachmentMessages() に渡される外部システムへの参照。
 * 添付パイプラインの外にある実行時状態（Config、CompressionPipeline、AgentRegistry など）の
 * 読み取り専用スナップショットである。
 *
 * 外部システムへの依存がコンテキストのライフサイクルに焼き込まれないよう、
 * AttachmentToolUseContext（可変で長寿命の入れ物）とは分けている。
 *
 * 【補足】フィールドの多くは具体クラスではなく、必要なメソッドだけを書いた構造的な型（structural type）で
 * 宣言されている。TypeScript は名前ではなく形で型の互換性を判断するので、テストでは同じ形の
 * オブジェクトリテラルを渡すだけでモックできる（Java のように interface を implements する必要はない）。
 */
export interface AttachmentExternalContext {
  /** Model selected for model-aware Agent listing descriptions, when known. （モデルに応じて変わるエージェント一覧の説明文のために使う、選択中のモデル（分かる場合）） */
  effectiveModel?: string;

  /** SDK consumption files whose initial contents form the stable prompt prefix. （SDK 経由で取り込まれるファイル。その初期内容が安定したプロンプトのプレフィックスを構成する） */
  sdkMemoryFileStates?: ReadonlyArray<{
    filePath: string;
    content: string;
    timestamp: number;
    isPartialView?: boolean;
    retainIfMissing?: boolean;
  }>;

  /** MemoryContextManager for startup memory seeding and relevant_memories. （起動時のメモリ初期投入と relevant_memories 添付のための MemoryContextManager） */
  memoryContextManager?: {
    getGlobalMemory(): string;
    getPluginMemory(): string;
    getEnvironmentMemory(): string;
    getLocalMemory(): string;
    getLoadedPaths(): ReadonlySet<string>;
    getCategorizedPaths?(): {
      global: readonly string[];
      plugin: readonly string[];
      project: readonly string[];
      local: readonly string[];
    } | null;
    /** JIT discovery: traverse upward from an accessed path to find unloaded AGENTS.md files. （JIT 探索: アクセスされたパスから上位ディレクトリへたどり、未読込の AGENTS.md を探す） */
    discoverContext?(
      accessedPath: string,
      trustedRoots: string[],
    ): Promise<string>;
    /** Returns paths discovered via JIT (not part of startup tiers). （JIT で発見したパスを返す（起動時の階層には含まれない）） */
    getJitDiscoveredPaths?(): {
      project: readonly string[];
      local: readonly string[];
    };
    /** Auto-memory MEMORY.md files loaded at startup, used to seed readFileState. （起動時に読み込んだ自動メモリの MEMORY.md。readFileState の初期投入に使う） */
    getAutoMemoryIndexFileStates?(): readonly ScopedMemoryIndexFileState[];
    /** Project rule files (.qwen/rules/*.md) loaded at startup, used to seed
     *  readFileState for mid-session change detection.
     *  （起動時に読み込んだプロジェクトのルールファイル（.qwen/rules/*.md）。セッション途中の変更検知のため
     *  readFileState の初期投入に使う） */
    getRuleFileStates?(): readonly RuleFileState[];
  };

  /** Current approval mode (string union, e.g. 'plan' | 'default' | 'auto_edit'). （現在の承認モード（文字列ユニオン型）） */
  approvalMode?: PermissionMode;

  /**
   * Path to the currently approved plan file (if in plan mode).
   *
   * 日本語
   * 現在承認されているプランファイルのパス（プランモード中の場合）。
   *
   * @deprecated Use planStateManager.getPlanFilePath() instead.（非推奨。代わりに planStateManager.getPlanFilePath() を使う）
   */
  approvedPlanPath?: string;

  /**
   * Absolute path to the plans directory (~/.${CONFIG_DIR}/plans or custom).
   * Required by plan-generators for slug → file path resolution.
   *
   * 日本語
   * プランディレクトリの絶対パス（~/.${CONFIG_DIR}/plans または独自設定）。
   * plan-generators がスラッグ（slug）からファイルパスを解決するのに必要。
   */
  plansDir?: string;

  /**
   * Current session ID.
   * Required by plan-generators for slug → file path resolution.
   *
   * 日本語
   * 現在のセッション ID。plan-generators がスラッグからファイルパスを解決するのに必要。
   */
  sessionId?: string;

  /** Current subagent progress list for team_context. （team_context 添付用の、現在のサブエージェント進捗リスト） */
  subagentProgress?: SubagentProgressEntry[];

  /**
   * MCP client manager snapshot for mcp_instructions_delta generation.
   * Provides connected server names and their instructions.
   *
   * 日本語
   * mcp_instructions_delta 生成用の MCP クライアントマネージャーのスナップショット。
   * 接続中のサーバー名とそのインストラクションを提供する。
   */
  mcpClientManager?: {
    getConnectedServerInstructions(): Array<{
      serverName: string;
      instructions: string | undefined;
    }>;
    /**
     * Lazy MCP catalog source for the `mcp_lazy_tools_delta` generator.
     * Returns null before the main registry is attached; an empty array when
     * no server currently contributes deferred tools.
     *
     * 日本語
     * `mcp_lazy_tools_delta` ジェネレーター用の、遅延（lazy）MCP カタログの取得元。
     * メインのレジストリが接続される前は null、遅延ツールを提供するサーバーが現在無ければ空配列を返す。
     */
    getLazyMcpServerSnapshot?(): Array<
      import('../tools/mcp-lazy/tool-list-text.js').LazyMcpServerSnapshot
    > | null;
    /**
     * MCP tools declared to the model directly. Lets the lazy reminder tell a
     * tool that moved to the tool list from one that is gone.
     *
     * 日本語
     * モデルに直接宣言されている MCP ツール。遅延リマインダーが「ツール一覧側へ移動したツール」と
     * 「消えたツール」を区別できるようにする。
     */
    getDeclaredMcpToolNames?(): readonly string[];
    /** 当前会话是否以 lazy 模式注册 MCP 工具。 （現在のセッションが MCP ツールを lazy（遅延）モードで登録しているかどうか。※原文は中国語） */
    peekLazyMode?(): boolean | null;
  };

  /** Explicit host opt-in for @server:uri resource reads, separate from tools. （@server:uri 形式の MCP リソース読み込みを許可するための、ホスト側の明示的なオプトイン。ツールとは別扱い） */
  mcpResources?: {
    findResource(identifier: string): (Resource & { serverName: string }) | undefined;
    canUseServer(serverName: string): boolean;
    readResource(
      serverName: string,
      uri: string,
      signal: AbortSignal,
    ): Promise<ReadResourceResult | undefined>;
  };

  /**
   * Agent registry snapshot for agent_listing_delta generation.
   * Returns the list of currently enabled agent types with descriptions.
   * Used to re-announce the full set after compaction and to detect
   * add/remove deltas across turns.
   *
   * 日本語
   * agent_listing_delta 生成用のエージェントレジストリのスナップショット。
   * 現在有効なエージェント種別とその説明の一覧を返す。
   * 圧縮後に全体を再告知することと、ターン間の追加・削除の差分検出に使う。
   */
  agentRegistry?: {
    getAgentListing(modelId?: string): Array<{
      name: string;
      description: string;
    }>;
  };

  /**
   * Tool registry snapshot for attachment generators that need to gate
   * prompt reminders on whether a tool is actually enabled this turn. When
   * available, getTool(Agent) also supplies the concrete tool instance's
   * policy-filtered Agent listing.
   *
   * 日本語
   * ツールが今ターン実際に有効かどうかでプロンプトのリマインダーを出し分ける必要がある
   * 添付ジェネレーター向けの、ツールレジストリのスナップショット。利用可能な場合、
   * getTool(Agent) は具体的なツールインスタンスが持つ、ポリシーで絞り込まれたエージェント一覧も提供する。
   */
  toolRegistry?: {
    hasToolEnabled(name: string): boolean;
    getTool?(name: string): unknown;
    /** With CodeMode the agent reaches deferred MCP tools in scripts instead of the meta tools. （CodeMode では、エージェントはメタツールではなくスクリプト内から遅延 MCP ツールを利用する） */
    getCodeModeExposure?(): string | undefined;
  };
}

// ============================================================================
// Queued command type (for queued_command attachment)
// （キューに積まれたコマンドの型（queued_command 添付用））
// ============================================================================

/**
 * A command queued for injection into the next agent turn.
 *
 * Re-exported from `../input/types` for backward compatibility.
 * The canonical definition lives in the input pipeline module.
 *
 * 日本語
 * 次のエージェントのターンに注入するためにキューに積まれたコマンド。
 *
 * 後方互換性のために `../input/types` から再エクスポートしている。
 * 正式な定義は入力パイプラインのモジュール側にある。
 */
export type { QueuedCommand } from '../input/types.js';
