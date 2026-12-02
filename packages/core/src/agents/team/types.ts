/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Type definitions for the agent team system.
 *
 * Defines the persisted team configuration (TeamFile, TeamMember),
 * the distributed task model (SwarmTask), runtime context (TeamContext),
 * and teammate identity (TeammateIdentity).
 *
 * 日本語
 * エージェントのチームシステムの型定義です。
 * 永続化するチーム設定（TeamFile、TeamMember）、分散タスクのモデル（SwarmTask）、実行時のコンテキスト（TeamContext）、チームメンバーの識別情報（TeammateIdentity）を定義します。
 */

import type { DisplayMode } from '../backends/types.js';
import type { PermissionMode } from '../../hooks/types.js';

// 【補足】このファイルの役割: エージェントチーム（リーダー 1 人＋メンバー最大 10 人が協調する機能）で
// 使う型と定数の定義のみを置く（実行時ロジックは無い）。`interface` は Java のインターフェースと違い
// 「オブジェクトの形」を表す構造的型で、JSON に保存・復元するデータにそのまま使える。
// 主な利用元: ./TeamManager.ts（チーム実行の中心）、./tasks.ts（SwarmTask の永続化）、./teamHelpers.ts
// （ディレクトリ名・色の割り当て）、./identity.ts（TeammateIdentity）、packages/core/src/tools/team-create.ts /
// task-update.ts / send-message.ts などのツール実装。
// `import type` は型だけを取り込む構文で、コンパイル後の JS には残らない。

// ─── Team File ──────────────────────────────────────────────
//
// 日本語
// チームファイル

/**
 * Persisted at `~/.qwen/teams/{team-name}/config.json`.
 *
 * 日本語
 * ~/.qwen/teams/{team-name}/config.json に保存します。
 */
export interface TeamFile {
  /** Team name (sanitized, used as directory name). （チーム名です。正規化済みで、ディレクトリ名に使います。） */
  name: string;
  /** Optional human-readable description. （任意の、人が読める説明です。） */
  description?: string;
  /** Creation timestamp (ms since epoch). （作成時刻です。エポックからのミリ秒で表します。） */
  createdAt: number;
  /** Agent ID of the team leader. （チームリーダーのエージェント ID です。） */
  leadAgentId: string;
  /** Leader's session UUID (for discovery). （検出に使う、リーダーのセッション UUID です。） */
  leadSessionId?: string;
  /**
   * PID of the leader's process. Used by `team_create` to detect a
   * stale team: nothing deletes team dirs on normal exit (only an
   * explicit `team_delete` does), so without a liveness check the
   * `wx`-exclusive create would permanently wedge the name.
   *
   * 日本語
   * リーダーのプロセスの PID です。team_create が古いチームを検出するために使います。正常終了ではチームのディレクトリを消さず、明示的な team_delete でだけ消します。稼働状況を確認しなければ、wx による排他的な作成で名前が永久に使えなくなります。
   */
  leadPid?: number;
  /** Phase 2: pane IDs hidden from UI. （フェーズ 2。UI に表示しないペイン ID です。） */
  hiddenPaneIds?: string[];
  /** Paths pre-approved for teammate tool use. （チームメンバーがツールで使うことを事前承認したパスです。） */
  teamAllowedPaths?: TeamAllowedPath[];
  /** All team members (leader is not included). （チームの全メンバーです。リーダーは含みません。） */
  members: TeamMember[];
}

/**
 * A path pre-approved for a specific tool across the team.
 *
 * 日本語
 * チーム全体で特定のツールに対して事前承認したパスです。
 */
export interface TeamAllowedPath {
  /** Absolute filesystem path. （ファイルシステム上の絶対パスです。） */
  path: string;
  /** Tool name this approval applies to. （この承認の対象となるツール名です。） */
  toolName: string;
  /** Agent name that added this approval. （この承認を追加したエージェント名です。） */
  addedBy: string;
  /** When this approval was added (ms since epoch). （この承認を追加した時刻です。エポックからのミリ秒で表します。） */
  addedAt: number;
}

/**
 * A single team member (teammate, not the leader).
 *
 * 日本語
 * リーダー以外のチームメンバー一人です。
 */
export interface TeamMember {
  /** Unique agent ID (convention: "name@teamName"). （一意なエージェント ID です。慣例として "名前@チーム名" の形式にします。） */
  agentId: string;
  /** Human-readable name. （人が読める名前です。） */
  name: string;
  /** Agent type (e.g., subagent definition name). （エージェントの種類です。サブエージェントの定義名などを使います。） */
  agentType?: string;
  /** Model identifier override. （モデル識別子の上書き指定です。） */
  model?: string;
  /** Custom system prompt override. （独自のシステムプロンプトによる上書きです。） */
  prompt?: string;
  /** Assigned color for UI display. （UI に表示するために割り当てた色です。） */
  color?: string;
  /** When this member joined (ms since epoch). （このメンバーの参加時刻です。エポックからのミリ秒で表します。） */
  joinedAt: number;
  /** Working directory for this member. （このメンバーの作業ディレクトリです。） */
  cwd: string;
  /** Tmux pane ID (empty string for in-process). （Tmux のペイン ID です。同じプロセス内で実行する場合は空文字です。） */
  tmuxPaneId: string;
  /** Backend type used to spawn this member. （このメンバーの起動に使ったバックエンドの種類です。） */
  backendType?: DisplayMode;
  /** false = idle, undefined/true = active. （false はアイドルを示し、undefined または true はアクティブを示します。） */
  isActive?: boolean;
  /** Tool subscriptions (event channels). （ツールが購読するイベントのチャネルです。） */
  subscriptions: string[];
  /** Whether plan mode is required for this member. （このメンバーに計画モードが必要かを示します。） */
  planModeRequired?: boolean;
  /** Whether this member is restricted to read-only investigation. （このメンバーの作業を読み取り専用の調査に限るかを示します。） */
  readOnly?: boolean;
  /** Permission mode for this member. （このメンバーの承認モードです。） */
  mode?: PermissionMode;
  /** Phase 2: member's session UUID. （フェーズ 2。メンバーのセッション UUID です。） */
  sessionId?: string;
}

// ─── Distributed Tasks ──────────────────────────────────────
//
// 日本語
// 分散タスク

/** Task status values. （タスクの状態の値です。） */
export type SwarmTaskStatus = 'pending' | 'in_progress' | 'completed';

// 【補足】メンバー間で共有するタスク。blocks / blockedBy でタスク間の依存関係（DAG）を表し、
// blockedBy が全て完了するまでそのタスクは着手できない想定。ID は数値の連番を文字列で持つ（./tasks.ts が採番）。
/**
 * A single task in the distributed task system.
 * Persisted as `~/.qwen/tasks/{teamName}/{id}.json`.
 *
 * 日本語
 * 分散タスクシステムの一件のタスクです。~/.qwen/tasks/{teamName}/{id}.json に保存します。
 */
export interface SwarmTask {
  /** Auto-incremented task ID. （自動で増えるタスク ID です。） */
  id: string;
  /** Short title. （短いタイトルです。） */
  subject: string;
  /** Detailed description. （詳細な説明です。） */
  description: string;
  /** Present tense label for UI (e.g., "Running tests"). （「テストを実行中」のような、UI 用の現在の作業を示すラベルです。） */
  activeForm?: string;
  /** Agent ID of the current owner. （現在の所有者のエージェント ID です。） */
  owner?: string;
  /** Current task status. （タスクの現在の状態です。） */
  status: SwarmTaskStatus;
  /** Task IDs that this task blocks. （このタスクがブロックするタスクの ID です。） */
  blocks: string[];
  /** Task IDs that block this task. （このタスクをブロックしているタスクの ID です。） */
  blockedBy: string[];
  /** Arbitrary metadata. （任意のメタデータです。） */
  metadata?: Record<string, unknown>;
}

// ─── Runtime Context ────────────────────────────────────────
//
// 日本語
// 実行時のコンテキスト

// 【補足】TeamFile がディスクに保存される永続データなのに対し、TeamContext はメモリ上（Config）だけに持つ
// 実行時状態。teammates の `Record<string, {...}>` はキーが文字列の連想配列型（Java の Map<String, X> 相当だが実体は普通のオブジェクト）。
/**
 * Runtime context for an active team session.
 * Set on TeamCreate, cleared on TeamDelete. Stored on Config.
 *
 * 日本語
 * アクティブなチームセッションの実行時コンテキストです。TeamCreate で設定し、TeamDelete で消去します。Config に保存します。
 */
export interface TeamContext {
  /** Team name. （チーム名です。） */
  teamName: string;
  /** Agent ID of the team leader. （チームリーダーのエージェント ID です。） */
  leadAgentId: string;
  /** Map of teammate agent IDs → summary info. （チームメンバーのエージェント ID を、その概要情報に対応付けます。） */
  teammates: Record<
    string,
    {
      name: string;
      color?: string;
      cwd: string;
      spawnedAt: number;
    }
  >;
}

// ─── Teammate Identity ──────────────────────────────────────
//
// 日本語
// チームメンバーの識別情報

/**
 * Identity of a teammate, resolved via AsyncLocalStorage (in-process)
 * or dynamic context (pane-based, Phase 2).
 *
 * 日本語
 * チームメンバーの識別情報です。同じプロセス内では AsyncLocalStorage で解決します。フェーズ 2 のペイン方式では動的コンテキストで解決します。
 */
export interface TeammateIdentity {
  /** Unique agent ID (convention: "name@teamName"). （一意なエージェント ID です。慣例として "名前@チーム名" の形式にします。） */
  agentId: string;
  /** Human-readable agent name. （人が読めるエージェント名です。） */
  agentName: string;
  /** Team name this agent belongs to. （このエージェントが所属するチームの名前です。） */
  teamName: string;
  /** Assigned color for UI display. （UI に表示するために割り当てた色です。） */
  color?: string;
  /** Whether this agent is the team leader. （このエージェントがチームリーダーであるかを示します。） */
  isTeamLead: boolean;
  /** Whether this teammate must submit its plan for leader approval. （このメンバーが計画をリーダーに提出して承認を得る必要があるかを示します。） */
  planModeRequired?: boolean;
  /** Session ID of the parent (leader) session. （親であるリーダーのセッション ID です。） */
  parentSessionId?: string;
}

// ─── Constants ──────────────────────────────────────────────
//
// 日本語
// 定数の定義（コンスタント）

/** Maximum number of teammates allowed per team. （一つのチームに参加できるチームメンバーの最大数です。） */
export const MAX_TEAMMATES = 10;

/** Reserved name for the team leader (case-insensitive in messaging). （チームリーダーの予約名です。メッセージ送信では大文字小文字を区別しません。） */
export const LEADER_NAME = 'leader';

/** Directory name under ~/.qwen for team configs. （~/.qwen の下にあるチーム設定のディレクトリ名です。） */
export const TEAMS_DIR = 'teams';

/** Directory name under ~/.qwen for task files. （~/.qwen の下にあるタスクファイルのディレクトリ名です。） */
export const TASKS_DIR = 'tasks';

/** Filename for the team config within a team directory. （チームのディレクトリ内に置く設定ファイルの名前です。） */
export const TEAM_CONFIG_FILENAME = 'config.json';

/** Directory name for mailbox inboxes within a team directory. （チームのディレクトリ内にある受信箱のディレクトリ名です。） */
export const INBOXES_DIR = 'inboxes';

/**
 * Available teammate colors for UI display.
 * Ordered by visual distinctness; assigned round-robin.
 *
 * 日本語
 * UI に表示するチームメンバーの色です。見分けやすい順に並べ、順番に循環して割り当てます。
 */
export const TEAMMATE_COLORS = [
  '#FF6B6B', // red（赤）
  '#4ECDC4', // teal（青緑）
  '#45B7D1', // blue（青）
  '#FFA07A', // salmon（サーモン色）
  '#98D8C8', // mint（ミントグリーン）
  '#DDA0DD', // plum（プラム色）
  '#F0E68C', // khaki（カーキ色）
  '#87CEEB', // sky blue（空色のブルー）
  '#FFB347', // orange（オレンジ色）
  '#B0E0E6', // powder blue（パウダーブルー、淡い青）
] as const;
// 【補足】`as const` で配列を読み取り専用のタプル型（各要素がリテラル型）にする。実際の割り当ては
// ./teamHelpers.ts の assignTeammateColor() で行い、「先頭から未使用の色を選び、全部使用中なら
// メンバー数 % 色数 の位置の色を使う（循環）」方式。
