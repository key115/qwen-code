/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ツール実行結果まわりの共有型を定義する（実行ロジックは無い）。
//   - ToolResultBlock: 1 つのツール呼び出しの主結果（モデルへ返す tool_result の元）
//   - ToolPermissionDenial: 実行前に権限で拒否された呼び出しの記録（SDK の permission_denied 用）
//   - ToolExecutionPreflight*: 実行前チェック（preflight）の関数型と結果型
//   - ToolBridgeExecuteResult: 旧来の「まとめて実行」形式の結果
// 【補足】Tool Calling の流れ: モデルが tool_use ブロックで「このツールをこの引数で呼んで」と要求 →
// エージェントがツールを実行 → 結果を tool_result として次のユーザーメッセージに入れてモデルへ返す。
/**
 * 工具执行结果的共享类型：模型侧 block、权限拒绝与 preflight 结果。
 *
 * 日本語
 * ツール実行結果の共有型: モデル側のブロック、権限による拒否、事前チェック（preflight）の結果。
 */

import type { ModelToolUseBlock } from '../provider/event/modelCompleteEvent.js';
import type {
  ToolResultContent,
  ToolResultMessage,
} from '../tools/tool-result-message.js';
import type {
  ToolDenialKind,
  ToolPermissionDenialKind,
} from '../protocol/schemas/common.js';
import type { McpResultMeta } from '../mcp/tools/mcp-result.js';
import type { DiffStat } from '../tools/tools.js';
import type { ToolSettlement } from '../tool-executor/types.js';
export type { ToolSettlement } from '../tool-executor/types.js';

// ---------------------------------------------------------------------------
// 工具执行结果：使用工具域独立内容契约，在会话／请求边界转换
// （日本語訳: ツール実行結果。ツール領域独自のコンテンツ契約を使い、会話／要求の境界で変換する）
// ---------------------------------------------------------------------------

/**
 * 工具执行结束后的主结果；正文属于工具域，不是落盘或推理请求载荷。
 *
 * Emitted by the tool executor and consumed by the AgentLoop to build the
 * next user message in the conversation history.
 *
 * `toolUseResult` carries the structured execution payload persisted
 * alongside the flattened tool_result content.
 *
 * 日本語
 * ツール実行終了後の主結果。本文（content）はツール領域のものであり、そのまま保存されたり
 * 推論要求のペイロードになったりするものではない（境界で変換される）。
 * ツール実行器（tool executor）が発行し、AgentLoop が会話履歴の次のユーザーメッセージを
 * 組み立てるのに使う。
 * `toolUseResult` は、平坦化された tool_result の内容と並べて永続化される、構造化された実行結果を持つ。
 */
export interface ToolResultBlock {
  type: 'tool_result';
  tool_use_id: string;
  content: ToolResultContent;
  is_error: boolean;
  toolUseResult?: unknown;
  mcpMeta?: McpResultMeta;
  /** Host-only actual Read path when a hook replaced its output. （フックが出力を置き換えた場合の、ホスト専用の実際の Read パス） */
  readOutputReplacement?: string;
  toolDenialKind?: ToolDenialKind;
  userFeedback?: string;
  /**
   * File edit line/char deltas from file-write tools, display-neutral.
   * Mirrors `ToolCallResponseInfo.diffStat`; see its doc for the semantics.
   *
   * 日本語
   * ファイル書き込み系ツールによる行/文字数の増減（表示形式に依存しない）。
   * `ToolCallResponseInfo.diffStat` と同じ内容。意味はそちらのドキュメントを参照。
   */
  diffStat?: DiffStat;
}

// 【補足】実行前に拒否されたツール呼び出しの記録。decision_reason_type は拒否の理由の種類
// （ルール、権限モード、フック、分類器（classifier）、繰り返し呼び出しガード等）。
export interface ToolPermissionDenial {
  tool_name: string;
  tool_use_id: string;
  tool_input: Record<string, unknown>;
  message: string;
  tool_denial_kind?: ToolPermissionDenialKind;
  decision_reason_type?:
    | 'rule'
    | 'mode'
    | 'subcommandResults'
    | 'permissionPromptTool'
    | 'hook'
    | 'asyncAgent'
    | 'sandboxOverride'
    | 'workingDir'
    | 'safetyCheck'
    | 'classifier'
    | 'repeatedToolCall'
    | 'other';
  decision_reason?: string;
}

// 【補足】preflight（実行前チェック）の拒否結果。terminalReason を返すとクエリ全体を終了させられる。
export interface ToolExecutionPreflightDenied {
  allowed: false;
  reason: string;
  terminalReason?: string;
  decisionReasonType?: ToolPermissionDenial['decision_reason_type'];
  decisionReason?: string;
  toolDenialKind?: ToolDenialKind;
}

// 【補足】preflight の結果。allowed: true なら実行可（updatedInput で引数を差し替えることもある）。
// `allowed` の true/false で型が絞り込まれる判別共用体。
export type ToolExecutionPreflightResult =
  | { allowed: true; updatedInput?: Record<string, unknown> }
  | ToolExecutionPreflightDenied;

// 【補足】preflight 関数の型。モデルの tool_use ブロックを受け取り、実行してよいかを非同期に判定する。
export type ToolExecutionPreflight = (
  block: ModelToolUseBlock,
  signal?: AbortSignal,
) => Promise<ToolExecutionPreflightResult>;

// ---------------------------------------------------------------------------
// ToolBridgeExecuteResult — legacy batch-shape result
// （ToolBridgeExecuteResult — 旧来のまとめて実行する形の結果）
// ---------------------------------------------------------------------------

/**
 * Legacy batch-shaped result kept for test fixtures and preflight consumers.
 *
 * 日本語
 * テスト用フィクスチャと preflight の利用側のために残している旧来のバッチ形式の結果。
 */
export interface ToolBridgeExecuteResult {
  /** Internal execution evidence, never inferred from is_error. （内部の実行証拠。is_error から推測することはない） */
  settlement?: ReadonlyMap<string, ToolSettlement>;
  /** Primary tool_result blocks (1:1 with input toolUseBlocks). （主な tool_result ブロック（入力の toolUseBlocks と 1 対 1）） */
  toolResults: ToolResultBlock[];
  /**
   * All result messages from all tools, in execution order.
   * Includes tool_results + hook contexts + supplementary messages + stops.
   * Empty when no tools produced extra messages.
   *
   * 日本語
   * 全ツールの全結果メッセージを実行順に並べたもの。
   * tool_result + フックのコンテキスト + 補足メッセージ + 停止メッセージを含む。
   * 追加メッセージを出したツールが無ければ空。
   */
  allMessages: ToolResultMessage[];
  /** Tool calls denied before execution, for SDK permission_denied events/results. （実行前に拒否されたツール呼び出し。SDK の permission_denied イベント/結果用） */
  permissionDenials?: ToolPermissionDenial[];
  /** Terminal reason requested by a preflight guard. （preflight のガードが要求した終了理由） */
  terminalReason?: string;
  /** 仅运行时使用：具有真实完成证据的工具结果 ID。 （実行時専用: 実際に完了した証拠があるツール結果の ID） */
  confirmedToolResultIds?: ReadonlySet<string>;
  /** Runtime-only: successful polls to remove from repeated-call detection. （実行時専用: 成功したポーリング。繰り返し呼び出し検出の対象から外すもの） */
  repeatNeutralToolResultIds?: ReadonlySet<string>;
}

// ---------------------------------------------------------------------------
