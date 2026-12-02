/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { GenerateContentResponseUsageMetadata } from '@google/genai';
import type { GoalStateRecordPayloadV2 } from '@qwen-code/qwen-code-core';

// 【補足】このファイルの役割: セッションエクスポート機能で共通に使う型定義。
// collect.ts がチャット記録からこれらの型のデータを組み立て、normalize.ts が整形し、
// formatters/（markdown/html/json/jsonl）が各形式に変換する。
// 【補足】Export* 系の Tool/Config インターフェースは、core の Config や ToolRegistry の
// 「エクスポートで必要なメソッドだけ」を抜き出した最小の構造的型（structural typing）。
// TypeScript はメソッドの形が一致すれば実クラスをそのまま渡せる（Java のように implements 宣言は不要）ため、
// テストでは簡単なオブジェクトで代用でき、core への強い依存も避けられる。

export interface ExportToolLocation {
  path: string;
  line?: number | null;
}

export interface ExportToolInvocation {
  getDescription(): string;
  toolLocations(): ExportToolLocation[];
}

export interface ExportToolDefinition {
  displayName?: string;
  kind?: unknown;
  build?: (args: Record<string, unknown>) => ExportToolInvocation;
}

export interface ExportToolRegistry {
  getTool?: (toolName: string) => ExportToolDefinition | null | undefined;
}

export interface ExportConfig {
  getChannel?: () => string | undefined;
  getToolRegistry?: () => ExportToolRegistry | undefined;
}

/**
 * Universal export message format - SSOT for all export formats.
 * This is format-agnostic and contains all information needed for any export type.
 *
 * 日本語
 * すべてのエクスポート形式で共通の汎用メッセージ形式（SSOT = 唯一の情報源）。
 * 出力形式に依存せず、どのエクスポート形式にも必要な情報をすべて含む。
 * 【補足】`type` はリテラル型のユニオン（文字列のうちこの 4 つだけを許す型）で、Java の enum に近い役割。
 * `?:` は省略可能プロパティ。type に応じて message / toolCall / goalState のどれかが入る。
 */
export interface ExportMessage {
  uuid: string;
  parentUuid?: string | null;
  sessionId?: string;
  timestamp: string;
  type: 'user' | 'assistant' | 'system' | 'tool_call';

  /** For user/assistant messages （user / assistant メッセージ用の本文） */
  message?: {
    role?: string;
    parts?: Array<{ text: string }>;
    content?: string;
  };

  /** Model used for assistant messages （assistant メッセージを生成したモデル名） */
  model?: string;

  /**
   * The workspace agent that wrote this message (an `agent_message` reply, or
   * a message an agent posted into the session). Unset for the user's own
   * messages and the session's own assistant.
   *
   * 日本語
   * このメッセージを書いたワークスペースエージェント（`agent_message` の返信、または
   * エージェントがセッションに投稿したメッセージ）。ユーザー自身のメッセージや
   * セッション本体の assistant の場合は未設定。
   */
  author?: ExportMessageAuthor;

  /** Token usage for this message (mainly for assistant messages) （このメッセージのトークン使用量。主に assistant 用） */
  usageMetadata?: GenerateContentResponseUsageMetadata;

  /** For tool_call messages （tool_call メッセージ用のツール呼び出し情報） */
  toolCall?: {
    toolCallId: string;
    kind: string;
    title: string | object;
    status: 'pending' | 'in_progress' | 'completed' | 'failed';
    rawInput?: string | object;
    rawOutput?: unknown;
    content?: Array<{
      type: string;
      [key: string]: unknown;
    }>;
    locations?: Array<{
      path: string;
      line?: number | null;
    }>;
    timestamp?: number;
  };

  /**
   * For system messages that record a Goal transition: the journaled
   * `goal_state` record, including the bookkeeping ones the transcript view
   * hides, so an export shows every verdict and stop the Goal went through.
   * The payload is carried whole: the blocked audit and a pending checkpoint
   * are part of why a Goal continued or stopped.
   *
   * 日本語
   * Goal（目標）の状態遷移を記録する system メッセージ用: ジャーナルに記録された
   * `goal_state` レコード。トランスクリプト画面では隠される管理用レコードも含めることで、
   * エクスポートには Goal が経たすべての判定（verdict）と停止が表示される。
   * ペイロードは丸ごと保持する: ブロックされた監査情報や保留中のチェックポイントも、
   * Goal が継続/停止した理由の一部だからである。
   */
  goalState?: GoalStateRecordPayloadV2;
}

/** Who wrote a message other than the user or the session's assistant. （ユーザーでもセッション自身の assistant でもない、メッセージの書き手） */
export interface ExportMessageAuthor {
  /** The agent's display name. （エージェントの表示名） */
  name: string;
}

/**
 * Metadata for export session - contains aggregated statistics and session context.
 *
 * 日本語
 * エクスポート対象セッションのメタデータ。集計済みの統計情報とセッションの文脈情報を持つ。
 * 【補足】collect.ts の collectSessionMetadata() で組み立てられ、各形式の出力（HTML/Markdown のヘッダー表示、JSONL のメタデータ等）に使われる。
 */
export interface ExportMetadata {
  /** Session ID （セッション ID） */
  sessionId: string;
  /** ISO timestamp when session started （セッション開始時刻の ISO 形式タイムスタンプ） */
  startTime: string;
  /** Export timestamp （エクスポート実行時刻） */
  exportTime: string;
  /** Current working directory （カレントディレクトリ） */
  cwd: string;
  /** Git repository name, if available （Git リポジトリ名。取得できた場合のみ） */
  gitRepo?: string;
  /** Git branch name, if available （Git ブランチ名。取得できた場合のみ） */
  gitBranch?: string;
  /** Model used in the session （セッションで使われたモデル） */
  model?: string;
  /** Channel/source identifier （チャネル/起動元の識別子） */
  channel?: string;
  /** Number of user prompts in the session （セッション内のユーザープロンプト数） */
  promptCount: number;
  /** Context window utilization percentage (0-100) （コンテキストウィンドウ使用率 0〜100%） */
  contextUsagePercent?: number;
  /** Context window size in tokens (used for calculating percentage) （コンテキストウィンドウのトークン数。使用率の計算に使う） */
  contextWindowSize?: number;
  /** Total tokens used (prompt + completion) （総使用トークン数 = 入力 + 出力） */
  totalTokens?: number;
  /** Number of files written/edited （書き込み/編集したファイル数） */
  filesWritten?: number;
  /** Lines of code added （追加された行数） */
  linesAdded?: number;
  /** Lines of code removed （削除された行数） */
  linesRemoved?: number;
  /** Unique files referenced in the session (written files only) （セッションで参照した重複なしのファイル一覧。書き込んだファイルのみ） */
  uniqueFiles: string[];
}

/**
 * Complete export session data - the single source of truth.
 *
 * 日本語
 * エクスポート対象セッションの完全なデータ（唯一の情報源）。
 * 【補足】collectSessionData() → normalizeSessionData() → toMarkdown()/toHtml() 等の順に受け渡される。
 */
export interface ExportSessionData {
  sessionId: string;
  startTime: string;
  messages: ExportMessage[];
  /** Session metadata and statistics （セッションのメタデータと統計） */
  metadata?: ExportMetadata;
}
