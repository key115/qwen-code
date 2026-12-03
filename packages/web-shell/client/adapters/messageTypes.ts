/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonBackgroundTurn,
  DaemonSessionArtifactInput,
  DaemonInputAnnotation,
  DaemonInputSourceAnnotation,
  QwenAgentMessageMeta,
} from '@qwen-code/sdk/daemon';

import type { components } from '../components/managed/generated/managed-agent-api.js';

// 【補足】このファイルの役割: Web Shell の画面に表示する「メッセージ」（会話履歴の 1 行分）の型定義。
// daemon から届くトランスクリプトブロック（DaemonTranscriptBlock）を、transcriptToMessages.ts が
// これらの型（DaemonMessage）へ変換し、MessageList.tsx などの UI が role ごとに描画する。
// DaemonMessage は role プロパティで種類を判別する「判別可能ユニオン型（discriminated union）」で、
// `switch (msg.role)` と書くと各 case 内で TypeScript が型を自動で絞り込む（Java の sealed interface + パターンマッチに近い）。
// 型だけのモジュールなので実行時コードは無い（import type のみ）。

// 【補足】添付ファイルのプレビュー表示要求。Blob/テキストの実体、ワークスペース内パス、添付 ID のいずれかで中身を特定する。

export interface AttachmentPreviewRequest {
  name: string;
  mimeType?: string;
  data?: Blob;
  text?: string;
  workspacePath?: string;
  attachmentId?: string;
}

// 【補足】ツール呼び出しの状態: 待機中 → 実行中 → 完了 / 失敗。
export type DaemonMessageToolCallStatus =
  | 'pending'
  | 'in_progress'
  | 'completed'
  | 'failed';

// 【補足】ツールの種別（ACP プロトコルの ToolKind に対応）。UI のアイコンや表示方法の切り替えに使う。
export type DaemonMessageToolKind =
  | 'read'
  | 'edit'
  | 'delete'
  | 'move'
  | 'search'
  | 'execute'
  | 'think'
  | 'fetch'
  | 'switch_mode'
  | 'other';

export interface DaemonMessageToolCallLocation {
  file: string;
  line?: number;
}

// 【補足】ツール呼び出しの出力内容。type により使うフィールドが変わる:
//   'content' → content（テキスト等）、'diff' → path/oldText/newText（ファイル差分）、'terminal' → terminalId
export interface DaemonMessageToolCallContent {
  type: 'content' | 'diff' | 'terminal';
  content?: { type: string; text?: string; [key: string]: unknown };
  path?: string;
  oldText?: string;
  newText?: string;
  terminalId?: string;
}

// 【補足】1 回分のツール呼び出し（モデルがファイル読み取りやシェル実行などのツールを呼んだ記録）。
// subTools / subContent / agentPath はサブエージェント（Task ツール等で起動された子エージェント）の
// 中で行われた呼び出し・出力を親カードの中に入れ子表示するためのもの。
export interface DaemonMessageToolCall {
  callId: string;
  toolName: string;
  args?: Record<string, unknown>;
  executionMode?: 'foreground' | 'background';
  subagentSessionReady?: boolean;
  backgroundResultPending?: boolean;
  status: DaemonMessageToolCallStatus;
  parentToolCallId?: string;
  /** The producer's own call ID when `callId` is keyed by something else. （`callId` が別の値をキーにしている場合の、生成元自身の呼び出し ID） */
  toolCallId?: string;
  /** Stable producer identity from the daemon tool-block projection only. （daemon のツールブロック投影からのみ得られる、安定した生成元 ID） */
  generatedUiToolCallId?: string;
  title?: string;
  content?: readonly DaemonMessageToolCallContent[];
  rawOutput?: unknown;
  toolResult?: components['schemas']['PublicToolResult'];
  toolDetailsRevision?: number;
  locations?: DaemonMessageToolCallLocation[];
  kind?: DaemonMessageToolKind;
  startTime?: number;
  endTime?: number;
  wasCancelled?: boolean;
  subContent?: string;
  /**
   * Path-style identity of the agent that produced this call's sub-content,
   * e.g. `/root/general-purpose`. Carried from the transcript block's `agent`
   * field so the panel can name a subagent precisely instead of by type alone
   * — two parallel subagents of the same type are otherwise indistinguishable.
   *
   * 日本語
   * この呼び出しのサブコンテンツを生成したエージェントの、パス形式の識別子（例: `/root/general-purpose`）。
   * トランスクリプトブロックの `agent` フィールドから引き継ぐ。これによりパネルはサブエージェントを
   * 種類名だけでなく正確に名指しできる。同じ種類のサブエージェントが並列に動くと、種類だけでは区別できないため。
   */
  agentPath?: string;
  subTools?: DaemonMessageToolCall[];
  /** Transcript blocks folded into this tool presentation. （このツール表示にまとめられたトランスクリプトブロックの ID 一覧） */
  sourceBlockIds?: string[];
}

export interface DaemonMessageTodoItem {
  id: string;
  content: string;
  status: 'pending' | 'in_progress' | 'completed';
  priority?: 'high' | 'medium' | 'low';
  blockedBy?: string[];
}

/**
 * Who wrote a message when a transcript has more than one assistant voice, as
 * in a conversation several workspace agents work in. Absent in an ordinary
 * session, where the assistant needs no name.
 *
 * 日本語
 * トランスクリプトにアシスタントの「声」が複数ある場合（複数のワークスペースエージェントが同じ会話で
 * 作業する場合など）に、そのメッセージを誰が書いたかを表す。通常のセッションではアシスタントに名前は
 * 不要なので存在しない。
 */
export interface DaemonMessageAuthor {
  name: string;
  /** The agent's own color, when it has one. （エージェント固有の表示色。ある場合のみ） */
  color?: string;
}

/**
 * Fields shared by every history message. Kept as a base interface so a new
 * cross-cutting field is declared once rather than on each role.
 *
 * 日本語
 * すべての履歴メッセージに共通するフィールド。基底インターフェースにしておくことで、
 * 全 role に関わる新しいフィールドを role ごとではなく 1 箇所で宣言できる。
 * 【補足】TS の interface の extends は Java のインターフェース継承と同様にフィールドを引き継ぐ。
 */
export interface DaemonMessageMeta {
  sourceRecordIds?: string[];
  localCommandId?: string;
  backgroundTurn?: DaemonBackgroundTurn;
  /**
   * Admitted prompt this message belongs to, copied from the daemon-stamped
   * `promptId` of the transcript blocks it was built from.
   *
   * Unlike a block id (a per-projection ordinal), this survives a reload: the
   * live stream stamps it on assistant blocks, and a replay stamps it on the
   * user block, which is the same value the turn's persisted record carries.
   * Undefined for locally appended messages the daemon has not echoed yet.
   *
   * 日本語
   * このメッセージが属する、受理済みプロンプトの ID。元になったトランスクリプトブロックに
   * daemon が刻印した `promptId` をコピーしたもの。
   *
   * ブロック ID（投影ごとの連番）と違い、リロードしても変わらない。ライブストリームではアシスタントの
   * ブロックに、リプレイ（履歴の再生）ではユーザーのブロックに刻印され、どちらもそのターンの永続化レコードが
   * 持つ値と同じ。daemon がまだ echo していない、ローカルで追加しただけのメッセージでは undefined。
   */
  promptId?: string;
  /**
   * Wall-clock epoch milliseconds when the backing transcript block was first
   * observed, populated from `serverTimestamp ?? clientReceivedAt`. Surfaced
   * as a hover tooltip in the message list. Undefined for synthetic messages
   * that have no backing block.
   *
   * 日本語
   * 元のトランスクリプトブロックが最初に観測された時刻（エポックミリ秒の実時間）。
   * `serverTimestamp ?? clientReceivedAt`（サーバー時刻が無ければクライアント受信時刻）から設定する。
   * メッセージ一覧でホバー時のツールチップに表示される。元ブロックを持たない合成メッセージでは undefined。
   */
  timestamp?: number;
  /** Stable transcript blocks folded into this rendered message. （この表示メッセージにまとめられた、安定したトランスクリプトブロック） */
  sourceBlockIds?: string[];
  author?: DaemonMessageAuthor;
}

export interface DaemonUserMessage extends DaemonMessageMeta {
  id: string;
  role: 'user';
  content: string;
  images?: Array<{
    data: string;
    mimeType: string;
    /** Present when the image is a session attachment; keeps it re-fetchable. （画像がセッション添付のときに存在し、後から再取得できるようにする） */
    attachmentId?: string;
  }>;
  files?: Array<{
    name: string;
    mimeType: string;
    data?: Blob;
    text?: string;
    attachmentId?: string;
  }>;
  inputAnnotations?: DaemonInputAnnotation[];
  /** The other session that sent this message (`/send`, a sub-session launch). （このメッセージを送ってきた別セッション。`/send` やサブセッション起動など） */
  sentFrom?: DaemonInputSourceAnnotation;
  source?: string;
  /** `_meta.qwenAgentMessage` of an @-mention (`kind: 'agent_mention'`). （@メンションに付く `_meta.qwenAgentMessage`） */
  agentMessage?: QwenAgentMessageMeta;
}

export interface DaemonAssistantMessage extends DaemonMessageMeta {
  reportedArtifacts?: DaemonSessionArtifactInput[];
  id: string;
  role: 'assistant';
  content: string;
  isStreaming?: boolean;
  /** The block's `meta.source`, such as `slash_command` for command output. （ブロックの `meta.source`。コマンド出力なら `slash_command` など） */
  source?: string;
  /** Identifies subagent output rendered without its parent tool card. （親のツールカード無しで描画されるサブエージェント出力であることを示す） */
  parentToolCallId?: string;
  branchRecordId?: string;
  /**
   * Token usage folded onto this assistant block by the daemon SDK reducer
   * (summed when several blocks merge into one message). Summed again across a
   * turn's assistant messages for the per-turn total shown on the fold toggle.
   * Absent on sessions whose agent predates usage stamping.
   *
   * 日本語
   * daemon SDK の reducer がこのアシスタントブロックに集計したトークン使用量（複数ブロックが 1 メッセージに
   * まとまる場合は合算）。さらにターン内のアシスタントメッセージ全体で合算され、折りたたみトグルに
   * ターンごとの合計として表示される。使用量の記録に対応する前のエージェントのセッションには無い。
   */
  usage?: { inputTokens: number; outputTokens: number; cachedTokens?: number };
  /**
   * `_meta.qwenAgentMessage` of a workspace agent's reply in this session
   * (`kind: 'agent_message'`): its run status, error, steps and tokens.
   *
   * 日本語
   * このセッション内でのワークスペースエージェントの返信（`kind: 'agent_message'`）に付く
   * `_meta.qwenAgentMessage`。実行状態・エラー・ステップ数・トークン数を持つ。
   */
  agentMessage?: QwenAgentMessageMeta;
}

export interface DaemonThinkingMessage extends DaemonMessageMeta {
  id: string;
  role: 'thinking';
  content: string;
  isStreaming?: boolean;
  /** Identifies a subagent's thought rendered without its parent tool card. （親のツールカード無しで描画されるサブエージェントの思考であることを示す） */
  parentToolCallId?: string;
}

export interface DaemonToolGroupMessage extends DaemonMessageMeta {
  id: string;
  role: 'tool_group';
  tools: DaemonMessageToolCall[];
  /**
   * Thinking folded into this group like a tool (compact mode). Streaming
   * entries carry `isStreaming` so the summary can read "Thinking…" while
   * the model works, then settle to a click-to-expand row when done.
   * `beforeToolCallId` pins each thought to the tool that follows it so the
   * group renders in the original interleaved order; thoughts without one
   * trail the last tool.
   *
   * 日本語
   * ツールと同じようにこのグループへまとめられた思考（thinking、コンパクト表示時）。ストリーミング中の
   * 要素は `isStreaming` を持ち、モデルが考えている間は要約に「Thinking…」と表示し、終わったら
   * クリックで展開できる行に落ち着く。`beforeToolCallId` は各思考を「その直後のツール」に紐付け、
   * 元の交互の順序どおりに描画できるようにする。これが無い思考は最後のツールの後ろに並ぶ。
   */
  thoughts?: Array<{
    id?: string;
    content: string;
    isStreaming?: boolean;
    beforeToolCallId?: string;
    parentToolCallId?: string;
  }>;
}

export interface DaemonPlanMessage extends DaemonMessageMeta {
  id: string;
  role: 'plan';
  todos: DaemonMessageTodoItem[];
}

export interface DaemonSystemMessage extends DaemonMessageMeta {
  id: string;
  role: 'system';
  content: string;
  variant: 'info' | 'error' | 'warning';
  retryable?: boolean;
  source?: string;
  data?: unknown;
  images?: Array<{ data: string; mimeType: string }>;
  files?: Array<{
    name: string;
    mimeType: string;
    attachmentId?: string;
  }>;
}

// 【補足】ユーザーが直接実行したシェルコマンド（`!` プレフィックス等）とその出力。
export interface DaemonUserShellMessage extends DaemonMessageMeta {
  id: string;
  role: 'user_shell';
  command: string;
  output: string;
  cwd?: string;
}

// 【補足】/btw（by the way: 作業を止めずに横から質問する）コマンドの質問と回答。
export interface DaemonBtwMessage extends DaemonMessageMeta {
  id: string;
  role: 'btw';
  question: string;
  answer: string;
  isPending: boolean;
  /** Set when the question explains a background task, so the task's detail
   * panel can mirror the answer in place. Absent for typed /btw.
   * （質問がバックグラウンドタスクの説明を求めるものである場合に設定され、タスクの詳細パネルが
   * 同じ回答をその場に表示できるようにする。ユーザーが直接入力した /btw には無い） */
  taskId?: string;
}

// 【補足】insight_* は【推測】/insight 系コマンド（セッション分析レポート生成）の進捗・完了（出力 path）・エラー表示。
export interface DaemonInsightProgressMessage extends DaemonMessageMeta {
  id: string;
  role: 'insight_progress';
  stage: string;
  progress: number;
  detail?: string;
}

export interface DaemonInsightReadyMessage extends DaemonMessageMeta {
  id: string;
  role: 'insight_ready';
  path: string;
}

export interface DaemonInsightErrorMessage extends DaemonMessageMeta {
  id: string;
  role: 'insight_error';
  error: string;
}

// 【補足】画面に表示するメッセージの全種類のユニオン。role の値で種類を判別する。
export type DaemonMessage =
  | DaemonUserMessage
  | DaemonAssistantMessage
  | DaemonThinkingMessage
  | DaemonToolGroupMessage
  | DaemonPlanMessage
  | DaemonSystemMessage
  | DaemonUserShellMessage
  | DaemonBtwMessage
  | DaemonInsightProgressMessage
  | DaemonInsightReadyMessage
  | DaemonInsightErrorMessage;
