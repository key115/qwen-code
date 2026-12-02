/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 *
 * 日本語
 * エージェントランタイムの型です。
 * エージェントのプロンプト、モデル、実行環境、ツールの設定と、終了モードおよび対話エージェントの標準定義を含みます。
 * @fileoverview Agent runtime types.
 *
 * Contains the canonical definitions for agent configuration (prompt, model,
 * run, tool), termination modes, and interactive agent types.
 */

import type { Content, FunctionDeclaration } from '@google/genai';
import type { ReasoningEffort } from '../../core/reasoning-effort.js';

// ─── Agent Configuration ─────────────────────────────────────
//
// 日本語
// エージェントの設定です。

/**
 * Configures the initial prompt for an agent.
 *
 * 日本語
 * エージェントの初期プロンプトを設定します。
 */
export interface PromptConfig {
  /**
   * A single system prompt string that defines the agent's persona and instructions.
   * Templated via ${var} substitution, optionally suffixed with non-interactive
   * rules and user memory. Mutually exclusive with `renderedSystemPrompt`.
   *
   * 日本語
   * エージェントの役割や指示を定義する、1つのシステムプロンプト文字列です。
   * ${var} を置き換えるテンプレートで、必要に応じて非対話用のルールとユーザーメモリーを末尾に追加します。renderedSystemPrompt と同時には指定できません。
   */
  systemPrompt?: string;

  /**
   * A pre-rendered system instruction consumed verbatim — no templating, no
   * non-interactive suffix, no user-memory injection. Used by fork subagents
   * to share the parent conversation's exact cache prefix. Mutually exclusive
   * with `systemPrompt`.
   *
   * 日本語
   * 展開済みで、そのまま使うシステム指示です。テンプレートを展開せず、非対話用の追記やユーザーメモリーの挿入も行いません。
   * 分岐のサブエージェントはこれを使って、親の会話とキャッシュの接頭辞を完全に揃えます。systemPrompt と同時には指定できません。
   */
  renderedSystemPrompt?: string | Content;

  /**
   * Seed chat history. When set, fully replaces the default env bootstrap
   * (the caller owns the full prior context, e.g. fork inheriting parent
   * history). Can coexist with `systemPrompt` / `renderedSystemPrompt`.
   *
   * 日本語
   * チャットの初期履歴です。指定した場合は、既定の環境初期化を全体として置き換えます。
   * 呼び出し側は過去のコンテキスト全体を用意します。たとえば、分岐で親の履歴を継承するときに使います。systemPrompt または renderedSystemPrompt と併用できます。
   */
  initialMessages?: Content[];
}

/**
 * Configures the generative model parameters for an agent.
 *
 * 日本語
 * エージェントに使う生成モデルのパラメーターを設定します。
 */
export interface ModelConfig {
  /**
   * The name or identifier of the model to be used (e.g., 'qwen3-coder-plus').
   *
   * TODO: In the future, this needs to support 'auto' or some other string to support routing use cases.
   *
   * 日本語
   * 使用するモデルの名前または識別子です。たとえば 'qwen3-coder-plus' です。
   * 将来的には、モデルの振り分けに対応するため 'auto' などの値を受け付ける必要があります。
   */
  model?: string;

  /**
   * Reasoning effort for this agent alone, honored by
   * `SubagentManager.createAgentHeadless`: written onto the agent's own
   * content-generator config — never the session's — and limited to the tiers
   * `/effort` offers for the agent's model. Spawn paths that build their own
   * generator view (the in-process backend behind teammates and arena agents)
   * do not read it.
   *
   * 日本語
   * このエージェントだけに適用する推論強度です。SubagentManager.createAgentHeadless がエージェント専用のコンテンツジェネレーターの設定に書き込み、セッションの設定には書き込みません。
   * エージェントのモデルに対して /effort が提示する段階だけを使えます。チームメイトや Arena エージェント用の同一プロセスのバックエンドなど、独自にジェネレーターのビューを構築する起動経路では参照しません。
   */
  reasoningEffort?: ReasoningEffort;
}

/**
 * Configures the execution environment and constraints for an agent.
 *
 * TODO: Consider adding max_tokens as a form of budgeting.
 *
 * 日本語
 * エージェントの実行環境と制約を設定します。
 * トークン予算の設定として max_tokens を追加する余地があります。
 */
export interface RunConfig {
  /** The maximum execution time for the agent in minutes. （エージェントの最大実行時間です。分単位で指定します。） */
  max_time_minutes?: number;
  /**
   * The maximum number of conversational turns (a user message + model response)
   * before the execution is terminated. Helps prevent infinite loops.
   *
   * 日本語
   * 実行を終了するまでの最大ターン数です。1ターンは、ユーザーのメッセージとモデルの応答の組です。
   * 無限に繰り返すのを防ぎます。
   */
  max_turns?: number;
}

export type AgentExternalInput =
  | string
  | {
      kind: 'notification';
      text: string;
    };

/**
 * Configures the tools available to an agent during its execution.
 *
 * 日本語
 * エージェントが実行中に利用できるツールを設定します。
 */
export interface ToolConfig {
  /**
   * A list of tool names (from the tool registry) or full function declarations
   * exposed to the model.
   *
   * 日本語
   * モデルに公開する、レジストリのツール名または完全な関数宣言の一覧です。
   */
  tools: Array<string | FunctionDeclaration>;

  /**
   * Optional execution-layer allowlist. Tool declarations remain unchanged,
   * but calls outside this list are rejected before scheduling or approval.
   * Supports exact tool names and MCP server-level patterns.
   *
   * 日本語
   * 任意の実行時許可リストです。ツールの宣言は保持し、一覧の範囲外の呼び出しはスケジュールや承認に先立って拒否します。
   * ツール名の完全一致と、MCP サーバー単位のパターンに対応します。
   */
  executionAllowedTools?: string[];

  /**
   * Optional list of tool names to exclude from the agent's tool pool.
   * Applied after the allowlist and MCP bypass. Supports MCP server-level
   * patterns (e.g., "mcp__server" blocks all tools from that server).
   *
   * 日本語
   * エージェントが使うツールの候補から取り除く、任意のツール名一覧です。
   * 許可リストと MCP の例外処理の後で適用します。MCP サーバー単位のパターンにも対応し、たとえば "mcp__server" はそのサーバーの全ツールを除外します。
   */
  disallowedTools?: string[];
}

/**
 * Describes the possible termination modes for an agent.
 * This enum provides a clear indication of why an agent's execution ended.
 *
 * 日本語
 * エージェントが取り得る終了モードです。
 * 実行が終わった理由を、この列挙型で明示します。
 */
export enum AgentTerminateMode {
  /** The agent's execution terminated due to an unrecoverable error. （復旧できないエラーでエージェントの実行が終了しました。） */
  ERROR = 'ERROR',
  /** The agent's execution terminated because it exceeded the maximum allowed working time. （許可された作業時間の上限を超えたため、エージェントの実行が終了しました。） */
  TIMEOUT = 'TIMEOUT',
  /** The agent's execution successfully completed all its defined goals. （エージェントは定義されたすべてのゴールを達成しました。） */
  GOAL = 'GOAL',
  /** The agent's execution terminated because it exceeded the maximum number of turns. （最大ターン数を超えたため、エージェントの実行が終了しました。） */
  MAX_TURNS = 'MAX_TURNS',
  /** The agent's execution terminated after detecting a tool-call loop. （ツール呼び出しのループを検出したため、エージェントの実行が終了しました。） */
  LOOP_DETECTED = 'LOOP_DETECTED',
  /** The agent's execution was cancelled via an abort signal. （エージェントの実行は中断シグナルでキャンセルされました。） */
  CANCELLED = 'CANCELLED',
  /** The agent was gracefully shut down (e.g., arena/team session ended). （エージェントは処理を収束させてシャットダウンしました。Arena やチームのセッションが終了した場合などです。） */
  SHUTDOWN = 'SHUTDOWN',
  /** A tool hook returned `continue: false`. （ツールのフックが continue: false を返しました。） */
  HOOK_STOPPED = 'HOOK_STOPPED',
}

// ─── Agent Status ────────────────────────────────────────────
//
// 日本語
// エージェントの状態です。

/**
 * Canonical lifecycle status for any agent (headless, interactive, arena).
 *
 * State machine:
 *   INITIALIZING → RUNNING → IDLE ⇄ RUNNING → … → COMPLETED / FAILED / CANCELLED
 *
 * - INITIALIZING: Setting up (creating chat, loading tools).
 * - RUNNING:      Actively processing (model thinking / tool execution).
 * - IDLE:         Finished current work, waiting — can accept new messages.
 * - COMPLETED:    Finished for good (explicit shutdown). No further interaction.
 * - FAILED:       Finished with error (API failure, process crash, etc.).
 * - CANCELLED:    Cancelled by user or system.
 *
 * 日本語
 * ヘッドレス、対話、Arena の各エージェントに共通するライフサイクル状態です。
 * INITIALIZING → RUNNING → IDLE ⇄ RUNNING の遷移を経て、最終的に COMPLETED、FAILED、CANCELLED のいずれかになります。
 * - INITIALIZING はチャット作成やツール読み込みの準備中です。
 * - RUNNING はモデルの推論やツールの実行などの処理中です。
 * - IDLE は現在の作業を終えて待機中で、新しいメッセージを受け付けられます。
 * - COMPLETED は明示的にシャットダウンした終了状態です。以降は対話できません。
 * - FAILED は API の失敗やプロセスのクラッシュなど、エラーによる終了です。
 * - CANCELLED はユーザーまたはシステムによる中断です。
 */
export enum AgentStatus {
  INITIALIZING = 'initializing',
  RUNNING = 'running',
  IDLE = 'idle',
  COMPLETED = 'completed',
  FAILED = 'failed',
  CANCELLED = 'cancelled',
}

/** True for COMPLETED, FAILED, CANCELLED — agent is done for good. （COMPLETED、FAILED、CANCELLED の場合に true です。エージェントは終了しています。） */
export const isTerminalStatus = (s: AgentStatus): boolean =>
  s === AgentStatus.COMPLETED ||
  s === AgentStatus.FAILED ||
  s === AgentStatus.CANCELLED;

/** True for IDLE or COMPLETED — agent finished its work successfully. （IDLE または COMPLETED の場合に true です。エージェントは作業を正常に完了しています。） */
export const isSuccessStatus = (s: AgentStatus): boolean =>
  s === AgentStatus.IDLE || s === AgentStatus.COMPLETED;

/** True for terminal statuses OR IDLE — agent has settled (not actively working). （終了状態か IDLE の場合に true です。エージェントは現在の処理を終えています。） */
export const isSettledStatus = (s: AgentStatus): boolean =>
  s === AgentStatus.IDLE || isTerminalStatus(s);

/**
 * Lightweight configuration for an AgentInteractive instance.
 * Carries only interactive-specific parameters; the heavy runtime
 * configs (prompt, model, run, tools) live on AgentCore.
 *
 * 日本語
 * AgentInteractive インスタンス用の軽量な設定です。
 * 対話モード固有の引数だけを持ち、プロンプト、モデル、実行環境、ツールなどの設定は AgentCore が持ちます。
 */
export interface AgentInteractiveConfig {
  /** Unique identifier for this agent. （このエージェントの一意な識別子です。） */
  agentId: string;
  /** Human-readable name for display. （表示用の名前です。） */
  agentName: string;
  /** Optional initial task to start working on immediately. （設定すると、起動直後にこのタスクへ取りかかります。） */
  initialTask?: string;
  /** Max model round-trips per enqueued message (default: unlimited). （キューに入れたメッセージ1件あたりのモデルとの往復数の上限です。既定では無制限です。） */
  maxTurnsPerMessage?: number;
  /**
   * When true, the agent transitions to COMPLETED (terminal) instead of
   * IDLE when its message queue empties — for truly one-shot agents that
   * should not linger after finishing.
   *
   * Note: team teammates deliberately use `false` (the default). They
   * settle to IDLE rather than COMPLETED so they stay alive to receive
   * follow-up messages and auto-claim further tasks; the leader's wait
   * loop relies on that (see `hasActiveTeammates` /
   * `allTeammatesTerminated` in TeamManager).
   *
   * 日本語
   * true にすると、メッセージのキューが空になった時点で、待機中の IDLE の代わりに終了状態の COMPLETED へ移ります。完了後に常駐する必要がない単発のエージェントに使います。
   * チームメイトは意図的に既定の false を使います。COMPLETED にせず IDLE で待機し、追加メッセージを受け取ったり、後続タスクを自動で引き受けたりします。リーダーの待機ループはこの挙動に依存します。TeamManager の hasActiveTeammates と allTeammatesTerminated を参照してください。
   */
  completeOnIdle?: boolean;
  /** Max wall-clock minutes per enqueued message (default: unlimited). （キューに入れたメッセージ1件あたりの実時間の上限です。分単位で、既定では無制限です。） */
  maxTimeMinutesPerMessage?: number;
  /**
   * Optional conversation history from a parent session to seed the
   * agent's chat with prior context.
   *
   * 日本語
   * 親セッションの任意の会話履歴です。エージェントのチャットに、それまでの文脈として設定します。
   */
  chatHistory?: Content[];
  /**
   * Optional async context wrapper for every agent processing loop.
   * Used by team agents to preserve teammate identity across follow-up messages.
   *
   * 日本語
   * エージェントの各処理ループで使用する、任意の非同期コンテキストのラッパーです。
   * チームのエージェントは後続メッセージを処理する際にも、チームメイトの識別情報を保てます。
   */
  runInContext?: <T>(fn: () => T) => T;
}

/**
 * A message exchanged with or produced by an interactive agent.
 *
 * This is a UI-oriented data model (not the Gemini API Content type).
 * AgentInteractive is the sole writer; the UI reads via getMessages().
 *
 * 日本語
 * 対話エージェントとやり取りしたり、エージェントが生成したりするメッセージです。
 * UI 用のデータモデルです。Gemini API の Content 型とは別です。書き込みは AgentInteractive だけが行い、UI は getMessages() から取得します。
 */
export interface AgentMessage {
  /** Discriminator for the message kind. （メッセージの種類を区別する値です。） */
  role: 'user' | 'assistant' | 'tool_call' | 'tool_result' | 'info';
  /** The text content of the message. （メッセージのテキスト本文です。） */
  content: string;
  /** When the message was created (ms since epoch). （メッセージの作成時刻です。エポックからのミリ秒で表します。） */
  timestamp: number;
  /**
   * Whether this assistant message contains thinking/reasoning content.
   * Mirrors AgentStreamTextEvent.thought. Only meaningful when role is 'assistant'.
   *
   * 日本語
   * このアシスタントメッセージが思考や推論のテキストかを示します。
   * AgentStreamTextEvent.thought を反映し、role が 'assistant' のときだけ意味を持ちます。
   */
  thought?: boolean;
  /**
   * Optional metadata.
   *
   * For role='info': metadata.level?: 'info' | 'warning' | 'success' | 'error'
   *   Controls which status message component is rendered. Defaults to 'info'.
   * For role='tool_call': callId, toolName, args, description, renderOutputAsMarkdown, round
   * For role='tool_result': callId, toolName, success, resultDisplay, outputFile, round
   * For role='assistant' with error: error=true
   *
   * 日本語
   * 任意のメタデータです。
   * - role='info' の metadata.level は 'info'、'warning'、'success'、'error' のいずれかです。表示するステータスメッセージを決めます。既定は 'info' です。
   * - role='tool_call' は callId、toolName、args、description、renderOutputAsMarkdown、round を持ちます。
   * - role='tool_result' は callId、toolName、success、resultDisplay、outputFile、round を持ちます。
   * - role='assistant' のエラーは error=true です。
   */
  metadata?: Record<string, unknown>;
}

/**
 * The last model-visible answer in a message history, or undefined
 * when there is none. Scans most-recent-first; the first non-empty,
 * non-thought assistant message wins. Shared by the team pre-attach
 * recovery (TeamManager) and the arena final-text fallback
 * (ArenaManager) so both apply the same selection rule.
 *
 * 日本語
 * メッセージ履歴のうち、モデルに見える最後の回答を返します。なければ undefined です。
 * 新しい順に調べ、空でない最初の思考以外のアシスタントメッセージを選びます。
 * チームへの接続前の復旧（TeamManager）と Arena の最終テキストのフォールバック（ArenaManager）で、同じ選択規則を使います。
 */
export function lastVisibleAnswer(
  messages: readonly AgentMessage[],
): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    if (message.role !== 'assistant' || message.thought) continue;
    const text = message.content.trim();
    if (text) return text;
  }
  return undefined;
}

/**
 * Snapshot of in-progress streaming state for UI mid-switch handoff.
 * Returned by AgentInteractive.getInProgressStream().
 *
 * 日本語
 * UI が表示を切り替える途中で受け渡す、ストリーミング中の状態のスナップショットです。
 * AgentInteractive.getInProgressStream() が返します。
 */
export interface InProgressStreamState {
  /** Accumulated non-thought text so far in the current round. （現在のラウンドで、ここまでに蓄積した思考以外のテキストです。） */
  text: string;
  /** Accumulated thinking text so far in the current round. （現在のラウンドで、ここまでに蓄積した思考のテキストです。） */
  thinking: string;
  /** The reasoning-loop round number being streamed. （現在ストリーミング中の推論ループのラウンド番号です。） */
  round: number;
}
