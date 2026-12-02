/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content } from '@google/genai';
import type { WorktreeInfo } from '../../services/gitWorktreeService.js';
import type { DisplayMode } from '../backends/types.js';
import type { AgentStatus } from '../runtime/agent-types.js';

/**
 * Maximum number of concurrent agents allowed in an Arena session.
 *
 * 日本語
 * Arena セッションで同時に実行できるエージェントの最大数です。
 */
export const ARENA_MAX_AGENTS = 5;

/**
 * Represents the status of an Arena session.
 *
 * 日本語
 * Arena セッションの状態を表します。
 */
export enum ArenaSessionStatus {
  /** Session is being set up （セッションの準備中です。） */
  INITIALIZING = 'initializing',
  /** Session is running （セッションを実行中です。） */
  RUNNING = 'running',
  /** All agents finished their current task and are idle (can accept follow-ups) （すべてのエージェントが現在のタスクを終え、追加の指示を受けられる待機状態です。） */
  IDLE = 'idle',
  /** Session completed for good (winner selected or explicit end) （勝者の選択または明示的な終了により、セッションが完了しました。） */
  COMPLETED = 'completed',
  /** Session was cancelled （セッションがキャンセルされました。） */
  CANCELLED = 'cancelled',
  /** Session failed during initialization （セッションの初期化に失敗しました。） */
  FAILED = 'failed',
}

/**
 * Configuration for a model participating in the Arena.
 *
 * 日本語
 * Arena に参加するモデルの設定です。
 */
export interface ArenaModelConfig {
  /** Model identifier (e.g., 'qwen-coder-plus', 'gpt-4') （モデル ID です。たとえば 'qwen-coder-plus' や 'gpt-4' などです。） */
  modelId: string;
  /** Authentication type for this model （このモデルの認証種別です。） */
  authType: string;
  /** Display name for UI （UI に表示する名前です。） */
  displayName?: string;
  /** Optional API key override （API キーを上書きする場合の値です。） */
  apiKey?: string;
  /** Optional base URL override （ベース URL を上書きする場合の値です。） */
  baseUrl?: string;
}

/**
 * Configuration for an Arena session.
 *
 * 日本語
 * Arena セッションの設定です。
 */
export interface ArenaConfig {
  /** Unique identifier for this Arena session （この Arena セッションに固有の ID です。） */
  sessionId: string;
  /** The task/prompt to be executed by all agents （全エージェントに実行させるタスクまたはプロンプトです。） */
  task: string;
  /** Models participating in the Arena （Arena に参加するモデルです。） */
  models: ArenaModelConfig[];
  /** Maximum rounds for each agent task. No limit if unset. （各エージェントのタスクのラウンド数の上限です。未指定なら無制限です。） */
  maxRoundsPerAgent?: number;
  /**
   * Timeout for agent tasks and the post-spawn initial-settle wait.
   * No timeout if unset.
   *
   * 日本語
   * エージェントがタスクを行う時間と、起動後に全員が初回の処理を終えるのを待つ時間の上限です。未指定ならタイムアウトはありません。
   */
  timeoutSeconds?: number;
  /** Approval mode inherited from the main process (e.g., 'auto', 'suggest', etc.) （メインプロセスから継承する承認モードです。たとえば 'auto' や 'suggest' などです。） */
  approvalMode?: string;
  /** Source repository path （元のリポジトリのパスです。） */
  sourceRepoPath: string;
  /** Chat history from the parent session for agent context seeding. （エージェントの初期コンテキストに入れる、親セッションのチャット履歴です。） */
  chatHistory?: Content[];
}

/**
 * Statistics for an individual Arena agent.
 *
 * 日本語
 * 個々の Arena エージェントの統計です。
 */
export interface ArenaAgentStats {
  /** Number of completed rounds （完了したラウンドの数です。） */
  rounds: number;
  /** Total tokens used （使用したトークン数の合計です。） */
  totalTokens: number;
  /** Input tokens used （使用した入力トークン数です。） */
  inputTokens: number;
  /** Output tokens used （使用した出力トークン数です。） */
  outputTokens: number;
  /** Total execution time in milliseconds （実行時間の合計です。単位はミリ秒です。） */
  durationMs: number;
  /** Number of tool calls made （ツールを呼び出した回数です。） */
  toolCalls: number;
  /** Number of successful tool calls （ツール呼び出しに成功した回数です。） */
  successfulToolCalls: number;
  /** Number of failed tool calls （ツール呼び出しに失敗した回数です。） */
  failedToolCalls: number;
}

/**
 * Per-file change counts parsed from an agent's unified diff.
 *
 * 日本語
 * エージェントのユニファイド差分から集計した、ファイルごとの変更行数です。
 */
export interface ArenaFileChangeSummary {
  /** Repository-relative file path （リポジトリからの相対ファイルパスです。） */
  path: string;
  /** Added lines in this file （このファイルに追加した行数です。） */
  additions: number;
  /** Removed lines in this file （このファイルで削除した行数です。） */
  deletions: number;
}

/**
 * Aggregate change counts parsed from an agent's unified diff.
 *
 * 日本語
 * エージェントのユニファイド差分から集計した、全体の変更行数です。
 */
export interface ArenaDiffSummary {
  /** Files changed by this agent （このエージェントが変更したファイルです。） */
  files: ArenaFileChangeSummary[];
  /** Total added lines （追加した行数の合計です。） */
  additions: number;
  /** Total removed lines （削除した行数の合計です。） */
  deletions: number;
}

/**
 * Result from a single Arena agent.
 *
 * 日本語
 * 一つの Arena エージェントの結果です。
 */
export interface ArenaAgentResult {
  /** Agent identifier （エージェントの ID です。） */
  agentId: string;
  /** Model configuration used （使用したモデルの設定です。） */
  model: ArenaModelConfig;
  /** Final status （最終状態です。） */
  status: AgentStatus;
  /** Worktree information （ワークツリーの情報です。） */
  worktree: WorktreeInfo;
  /** Final text output from the agent （エージェントの最終テキスト出力です。） */
  finalText?: string;
  /** Error message if failed （失敗時のエラーメッセージです。） */
  error?: string;
  /** Execution statistics （実行の統計です。） */
  stats: ArenaAgentStats;
  /** Git diff of changes made （変更の Git 差分です。） */
  diff?: string;
  /** Parsed summary of the git diff （解析した Git 差分の要約です。） */
  diffSummary?: ArenaDiffSummary;
  /** Files modified by this agent （このエージェントが変更したファイルです。） */
  modifiedFiles?: string[];
  /** High-level implementation approach summary （実装方針の概要です。） */
  approachSummary?: string;
  /** Start timestamp （開始時刻です。） */
  startedAt: number;
  /** End timestamp （終了時刻です。） */
  endedAt?: number;
}

/**
 * Result from an Arena session.
 *
 * 日本語
 * Arena セッションの結果です。
 */
export interface ArenaSessionResult {
  /** Session identifier （セッションの ID です。） */
  sessionId: string;
  /** Original task （元のタスクです。） */
  task: string;
  /** Session status （セッションの状態です。） */
  status: ArenaSessionStatus;
  /** Results from all agents （全エージェントの結果です。） */
  agents: ArenaAgentResult[];
  /** Start timestamp （開始時刻です。） */
  startedAt: number;
  /** End timestamp （終了時刻です。） */
  endedAt?: number;
  /** Total duration in milliseconds （経過時間の合計です。単位はミリ秒です。） */
  totalDurationMs?: number;
  /** Whether the repository was auto-initialized （リポジトリを自動で初期化したかどうかです。） */
  wasRepoInitialized: boolean;
  /** Selected winner (agent ID) if user has chosen （ユーザーが勝者を選んだ場合の、勝者のエージェント ID です。） */
  selectedWinner?: string;
}

/**
 * Options for starting an Arena session.
 *
 * 日本語
 * Arena セッションの開始オプションです。
 */
export interface ArenaStartOptions {
  /** Models to participate (at least 2, max ARENA_MAX_AGENTS) （参加モデルです。最低 2 件、最大 ARENA_MAX_AGENTS 件です。） */
  models: ArenaModelConfig[];
  /** The task/prompt for all agents （全エージェントに渡すタスクまたはプロンプトです。） */
  task: string;
  /** Maximum rounds per agent （エージェントごとの最大ラウンド数です。） */
  maxRoundsPerAgent?: number;
  /** Timeout in seconds （タイムアウト時間です。単位は秒です。） */
  timeoutSeconds?: number;
  /** Approval mode to use for agents (inherited from main process) （エージェントが使う承認モードです。メインプロセスから継承します。） */
  approvalMode?: string;
  /** Initial terminal columns for agent PTYs (default: process.stdout.columns or 120) （エージェントの PTY の初期列数です。既定は process.stdout.columns または 120 です。） */
  cols?: number;
  /** Initial terminal rows for agent PTYs (default: process.stdout.rows or 40) （エージェントの PTY の初期行数です。既定は process.stdout.rows または 40 です。） */
  rows?: number;
  /** Display mode preference （優先する表示モードです。） */
  displayMode?: DisplayMode;
  /**
   * Optional chat history from the main session to seed each arena agent
   * with conversational context. When provided, this history is prepended
   * to each agent's chat so they understand the prior conversation.
   *
   * 日本語
   * Arena の各エージェントに会話の文脈を渡す、任意のメインセッションのチャット履歴です。指定すると各エージェントのチャットの先頭に追加し、以前の会話を把握できるようにします。
   */
  chatHistory?: Content[];
}

/**
 * Callback functions for Arena events.
 *
 * 日本語
 * Arena イベントのコールバック関数です。
 */
export interface ArenaCallbacks {
  /** Called when an agent starts （エージェントの起動時に呼びます。） */
  onAgentStart?: (agentId: string, model: ArenaModelConfig) => void;
  /** Called when an agent completes （エージェントの完了時に呼びます。） */
  onAgentComplete?: (result: ArenaAgentResult) => void;
  /** Called when agent stats are updated （エージェントの統計を更新したときに呼びます。） */
  onAgentStatsUpdate?: (
    agentId: string,
    stats: Partial<ArenaAgentStats>,
  ) => void;
  /** Called when the arena session completes （Arena セッションの完了時に呼びます。） */
  onArenaComplete?: (result: ArenaSessionResult) => void;
  /** Called on arena error （Arena でエラーが発生したときに呼びます。） */
  onArenaError?: (error: Error) => void;
}

/**
 * File format for per-agent status (child → main process).
 * Written atomically by ArenaAgentClient to
 * `<arenaSessionDir>/agents/<safeAgentId>.json`.
 *
 * 日本語
 * 子プロセスからメインプロセスへ渡す、エージェントごとの状態ファイルの形式です。ArenaAgentClient が <arenaSessionDir>/agents/<safeAgentId>.json へ不可分に書き込みます。
 */
export interface ArenaStatusFile {
  agentId: string;
  status: AgentStatus;
  updatedAt: number;
  rounds: number;
  currentActivity?: string;
  stats: ArenaAgentStats;
  finalSummary: string | null;
  error: string | null;
}

/**
 * File format for the arena session config file (`config.json`).
 *
 * Initially written by GitWorktreeService with static config fields
 * (arenaSessionId, sourceRepoPath, worktreeNames, baseBranch, createdAt).
 * Dynamically updated by ArenaManager with agent status data during polling.
 *
 * 日本語
 * Arena セッションの設定ファイル config.json の形式です。
 * 初回は GitWorktreeService が固定の設定フィールド（arenaSessionId、sourceRepoPath、worktreeNames、baseBranch、createdAt）を書きます。ArenaManager はポーリング中にエージェントの状態で更新します。
 */
export interface ArenaConfigFile {
  /** Arena session identifier （Arena セッションの ID です。） */
  arenaSessionId: string;
  /** Source repository path （元のリポジトリのパスです。） */
  sourceRepoPath: string;
  /** Names of worktrees created （作成したワークツリーの名前です。） */
  worktreeNames: string[];
  /** Base branch used for worktrees （ワークツリーの基にしたブランチです。） */
  baseBranch?: string;
  /** Timestamp when the session was created （セッションを作成した時刻です。） */
  createdAt: number;
  /** Timestamp of the last status update (set by ArenaManager polling) （最後に状態を更新した時刻です。ArenaManager のポーリングで設定します。） */
  updatedAt?: number;
  /** Per-agent status data, keyed by agentId (set by ArenaManager polling) （agentId をキーにしたエージェントごとの状態です。ArenaManager のポーリングで設定します。） */
  agents?: Record<string, ArenaStatusFile>;
}

/**
 * Control signal format for control.json (main → child process).
 * Written by ArenaManager, consumed (read + deleted) by ArenaAgentClient.
 *
 * 日本語
 * メインプロセスから子プロセスに渡す、control.json の制御シグナルの形式です。ArenaManager が書き、ArenaAgentClient が読んで削除します。
 */
export interface ArenaControlSignal {
  type: 'shutdown' | 'cancel';
  reason: string;
  timestamp: number;
}

/**
 * Convert an agentId (e.g. "arena-xxx/qwen-coder-plus") to a filename-safe
 * string by replacing path-unsafe characters with "--".
 *
 * 日本語
 * "arena-xxx/qwen-coder-plus" などの agentId を、パスに使えない文字を "--" に置き換えてファイル名に使える文字列へ変換します。
 */
export function safeAgentId(agentId: string): string {
  return agentId.replace(/[/\\:*?"<>|]/g, '--');
}

/**
 * Internal state for tracking an Arena agent during execution.
 *
 * 日本語
 * 実行中の Arena エージェントを追跡する内部状態です。
 */
export interface ArenaAgentState {
  /** Agent identifier （エージェントの ID です。） */
  agentId: string;
  /** Model configuration （モデル設定です。） */
  model: ArenaModelConfig;
  /** Current status （現在の状態です。） */
  status: AgentStatus;
  /** Worktree information （ワークツリーの情報です。） */
  worktree: WorktreeInfo;
  /** Abort controller for cancellation （キャンセルに使う中止コントローラーです。） */
  abortController: AbortController;
  /** Current statistics （現在の統計です。） */
  stats: ArenaAgentStats;
  /** Start timestamp （開始時刻です。） */
  startedAt: number;
  /** Accumulated text output （蓄積したテキスト出力です。） */
  accumulatedText: string;
  /** Promise for the agent execution （エージェントの実行を表す Promise です。） */
  executionPromise?: Promise<void>;
  /** Error if failed （失敗した場合のエラーです。） */
  error?: string;
  /** Unique session ID for this agent (for telemetry correlation) （このエージェントに固有のセッション ID です。テレメトリの関連付けに使います。） */
  agentSessionId: string;
  /** Flush latest counters into `stats` (set by in-process event bridge) （最新のカウンターを stats へ反映します。プロセス内のイベント中継が設定します。） */
  syncStats?: () => void;
}
