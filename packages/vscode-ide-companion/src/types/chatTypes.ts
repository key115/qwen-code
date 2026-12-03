/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import type {
  ModelInfo,
  AvailableCommand,
  SessionNotification,
} from '@agentclientprotocol/sdk';
import type { SlashCommandNotification } from './acpTypes.js';
import type { ApprovalModeValue } from './approvalModeValueTypes.js';

// 【補足】このファイルの役割:
// - 拡張ホスト側（Node.js）でチャット機能を扱うときの共通型を定義する。
// - 中心は QwenAgentCallbacks: CLI（エージェント）からのイベントを UI へ伝えるためのコールバック集。
//   packages/vscode-ide-companion/src/services/qwenSessionUpdateHandler.ts や qwenAgentManager.ts が
//   これを呼び、Webview プロバイダー側が実装を渡す（Java の Listener インターフェースに相当。ただし
//   各メソッドは optional なので、必要なものだけ実装すればよい）。

// 【補足】チャット画面に表示・保存される確定メッセージ 1 件。role の 'thinking' はモデルの思考過程。
export interface ChatMessage {
  role: 'user' | 'assistant' | 'thinking';
  content: string;
  timestamp: number;
  source?: string;
  /**
   * The ACP session id that produced this message, if known. The webview
   * persists messages keyed by the local conversation id, which equals the
   * ACP session id once a session is bound (see SessionMessageHandler.
   * updateCurrentConversationId). Forwarding the originating session id with
   * the message lets receivers attribute it to the conversation that owns
   * the work even if the user has since switched the active panel to a
   * different conversation (e.g. for background notification follow-ups).
   *
   * 日本語
   * このメッセージを生成した ACP セッション ID（分かる場合）。Webview はメッセージをローカルの
   * 会話 ID をキーにして保存しており、セッションが紐付いた後はその会話 ID が ACP セッション ID と
   * 等しくなる（SessionMessageHandler.updateCurrentConversationId を参照）。発信元のセッション ID を
   * メッセージと一緒に渡すことで、ユーザーがその後アクティブなパネルを別の会話に切り替えていても、
   * 受け手はメッセージをその作業を所有する会話に帰属させられる（例: バックグラウンド通知の追跡メッセージ）。
   */
  sessionId?: string;
}

// 【補足】エージェントが提示する作業計画（TODO リスト）の 1 項目。
export interface PlanEntry {
  content: string;
  priority?: 'high' | 'medium' | 'low';
  status: 'pending' | 'in_progress' | 'completed';
}

// 【補足】ツール呼び出しの開始・更新を UI に伝えるデータ。toolCallId をキーに UI 側で同じカードへマージされる。
// kind はツール種別（read / edit / execute など）、rawInput / rawOutput はツールの生の引数・結果、
// locations は関連するファイル位置（クリックでエディタを開く用）。
export interface ToolCallUpdateData {
  toolCallId: string;
  kind?: string;
  title?: string;
  status?: string;
  rawInput?: unknown;
  rawOutput?: unknown;
  content?: Array<Record<string, unknown>>;
  locations?: Array<{ path: string; line?: number | null }>;
  timestamp?: number;
}

// 【補足】トークン使用量の通知ペイロード。tokenLimit はモデルのコンテキストウィンドウ上限（残量表示に使う）。
export interface UsageStatsPayload {
  usage?: {
    // SDK field names (primary)
    // SDK のフィールド名（こちらが主）
    inputTokens?: number | null;
    outputTokens?: number | null;
    thoughtTokens?: number | null;
    totalTokens?: number | null;
    cachedReadTokens?: number | null;
    cachedWriteTokens?: number | null;
    // Legacy field names (compat with older CLI builds)
    // 旧フィールド名（古い CLI ビルドとの互換用）
    promptTokens?: number | null;
    completionTokens?: number | null;
    thoughtsTokens?: number | null;
    cachedTokens?: number | null;
  } | null;
  durationMs?: number | null;
  tokenLimit?: number | null;
}

// 【補足】エージェントからのイベントを受け取るコールバック集。主なもの:
// - onMessage: 確定メッセージ / onStreamChunk: 応答テキストの断片 / onThoughtChunk: 思考の断片
// - onToolCall: ツール実行状況 / onPlan: 作業計画 / onEndTurn: 1 ターン（応答）の終了
// - onModeInfo / onModeChanged: 承認モード / onModelInfo / onModelChanged / onAvailableModels: モデル情報
// - onUsageUpdate: トークン使用量 / onDisconnected: CLI プロセスの終了（終了コードとシグナル）
// `?:` 付きのため未設定でもよく、呼び出し側は存在チェックしてから呼ぶ。
export interface QwenAgentCallbacks {
  onMessage?: (message: ChatMessage) => void;
  onStreamChunk?: (chunk: string) => void;
  onThoughtChunk?: (chunk: string) => void;
  onToolCall?: (update: ToolCallUpdateData) => void;
  onPlan?: (entries: PlanEntry[]) => void;
  onEndTurn?: (reason?: string, source?: string) => void;
  onModeInfo?: (info: {
    currentModeId?: ApprovalModeValue;
    availableModes?: Array<{
      id: ApprovalModeValue;
      name: string;
      description: string;
    }>;
  }) => void;
  onModeChanged?: (modeId: ApprovalModeValue) => void;
  onUsageUpdate?: (stats: UsageStatsPayload) => void;
  onModelInfo?: (info: ModelInfo) => void;
  onModelChanged?: (model: ModelInfo) => void;
  onAvailableCommands?: (commands: AvailableCommand[]) => void;
  onAvailableSkills?: (skills: string[]) => void;
  onAvailableModels?: (models: ModelInfo[]) => void;
  onDisconnected?: (code: number | null, signal: string | null) => void;
  onSlashCommandNotification?: (event: SlashCommandNotification) => void;
  /**
   * Raw ACP session/update notification, forwarded verbatim for consumers
   * that reduce the transcript themselves (e.g. the WebShell transcript UI).
   *
   * 日本語
   * 生の ACP session/update 通知。トランスクリプトを自前で組み立てる利用者（例: WebShell の
   * トランスクリプト UI）向けに、加工せずそのまま転送する。
   */
  onTranscriptUpdate?: (notification: SessionNotification) => void;
}

// 【補足】ToolCallUpdateData より詳細な、ACP の tool_call / tool_call_update 通知に近い形の型。
// content には通常の出力（type: 'content'）と差分（type: 'diff'。oldText → newText）が入る。
// `[key: string]: unknown` はインデックスシグネチャで、定義外のプロパティも許容する（前方互換のため）。
export interface ToolCallUpdate {
  type: 'tool_call' | 'tool_call_update';
  toolCallId: string;
  kind?: string;
  title?: string;
  status?: 'pending' | 'in_progress' | 'completed' | 'failed';
  rawInput?: unknown;
  rawOutput?: unknown;
  content?: Array<{
    type: 'content' | 'diff';
    content?: {
      type: string;
      text?: string;
      [key: string]: unknown;
    };
    path?: string;
    oldText?: string | null;
    newText?: string;
    [key: string]: unknown;
  }>;
  locations?: Array<{
    path: string;
    line?: number | null;
  }>;
  timestamp?: number; // Add timestamp field for message ordering （メッセージの並び順を決めるためのタイムスタンプ）
  /** Server-side metadata including timestamp for correct ordering （正しい並び順のためのタイムスタンプを含む、サーバー側のメタデータ） */
  _meta?: {
    timestamp?: number;
    toolName?: string;
    [key: string]: unknown;
  };
}
