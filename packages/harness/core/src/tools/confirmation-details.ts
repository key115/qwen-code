/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Serializable confirmation details — the UI data payload attached to each
 * permission request.  Discriminated on `type`.
 *
 * These types are pure data (no callbacks) and are safe to serialize across
 * process boundaries (e.g. for remote approval UIs).
 *
 * 日本語
 * シリアライズ可能な確認詳細 — 各権限リクエストに添付される UI 用データ。`type` で判別する。
 * これらの型は純粋なデータ（コールバックを含まない）なので、プロセス境界を越えて
 * シリアライズしても安全（例: リモートの承認 UI）。
 */

// 【補足】このファイルの役割: ツール実行前にユーザーへ承認を求めるとき、UI に何を表示するかのデータ型。
// type の値（'edit' = ファイル編集の差分、'exec' = シェルコマンド、'mcp' = MCP ツール呼び出し 等）で
// 中身が変わる判別可能ユニオン。生成は tools/confirmation-details-builder.ts、表示は CLI の
// 確認ダイアログや SDK/リモート承認 UI が担う。tool-executor/types.ts の WaitingToolCall が保持する。

import type { DiffStat } from './tools.js';
import type { Question } from './ask-user-types.js';
import type {
  ASK_USER_TOOL_NAME,
  EXIT_PLAN_MODE_TOOL_NAME,
} from './tool-names.js';
import type { WorkflowMeta } from '../workflows/workflow-types.js';

export type SerializableConfirmationDetails =
  | {
      type: 'info';
      title: string;
      systemMessage?: string;
      prompt: string;
      urls?: string[];
      /**
       * Marks a special info confirmation. 'auto_mode_breaker' renders as a
       * plain proceed/don't-proceed gate carrying the breaker notice, instead
       * of the usual tool-approval options.
       *
       * 日本語
       * 特殊な info 確認であることを示す。'auto_mode_breaker' の場合は、通常のツール承認の
       * 選択肢ではなく、ブレーカー（自動モード停止）の通知を伴う単純な「続行/中止」の確認として描画する。
       */
      kind?: 'auto_mode_breaker';
    }
  | {
      type: 'edit';
      title: string;
      systemMessage?: string;
      fileName: string;
      filePath: string;
      /** Workspace-aware display path (relative, ~/..., or absolute). （ワークスペースを考慮した表示用パス。相対・~/...・絶対のいずれか） */
      displayPath?: string;
      fileDiff: string;
      originalContent: string | null;
      newContent: string;
      isModifying?: boolean;
      diffStat?: DiffStat;
      /**
       * Set by `projectConfirmationDetailsForExternalUse` when the details were
       * too large to carry verbatim on an external permission frame: the
       * content fields above are then bounded previews, not the full bodies.
       * Never set on locally rendered details.
       *
       * 日本語
       * 詳細が大きすぎて外部の権限フレームにそのまま載せられない場合に
       * `projectConfirmationDetailsForExternalUse` が設定する。このとき上のコンテンツ系フィールドは
       * 全文ではなく上限付きのプレビューになる。ローカルで描画する詳細には設定されない。
       */
      truncated?: boolean;
    }
  | {
      type: 'exec';
      title: string;
      systemMessage?: string;
      command: string;
      rootCommand: string;
      rootCommands: string[];
      commands?: string[];
      /** AI-generated description of what the command does. （コマンドの内容を AI が説明した文） */
      description?: string;
      isCompound?: boolean;
      /**
       * False when no "always allow" option should be offered — the prompt
       * is a catastrophic-removal finding no rule should cover.
       *
       * 日本語
       * 「常に許可」の選択肢を出すべきでないとき false。壊滅的な削除（例: rm -rf /）を検出した
       * 確認であり、どんな許可ルールでも自動承認されるべきでないため。
       */
      persistable?: boolean;
    }
  | {
      type: 'mcp';
      title: string;
      systemMessage?: string;
      serverName: string;
      toolName: string;
      toolDisplayName: string;
      toolArgs?: Record<string, unknown>;
      toolDescription?: string;
      toolParameterSchema?: unknown;
    }
  | {
      // 【補足】typeof 定数 は「その定数の値（文字列リテラル型）」を型として使う書き方。import type でも型位置なら使える。
      type: typeof ASK_USER_TOOL_NAME;
      title: string;
      systemMessage?: string;
      questions: Question[];
    }
  | {
      type: typeof EXIT_PLAN_MODE_TOOL_NAME;
      title: string;
      systemMessage?: string;
      planPath: string;
      /** Optional plan body included for remote approval UIs that cannot read planPath. （planPath のファイルを読めないリモート承認 UI のために同梱する、任意の計画本文） */
      planContent?: string;
    }
  | {
      type: 'file_read';
      title: string;
      systemMessage?: string;
      filePath: string;
      /** Workspace-aware display path (relative, ~/..., or absolute). （ワークスペースを考慮した表示用パス。相対・~/...・絶対のいずれか） */
      displayPath: string;
      prompt?: string;
    }
  | {
      type: 'workflow';
      title: string;
      systemMessage?: string;
      prompt?: string;
      workflowName?: string;
      description?: string;
      source: 'inline' | 'name' | 'scriptPath' | 'unknown';
      script?: string;
      scriptPath?: string;
      args?: unknown;
      meta?: WorkflowMeta;
    }
  | {
      // 【補足】同じツールを同じ引数で閾値以上繰り返したときに出す確認（ループ暴走の検知）。
      type: 'repeated_tool_call';
      title: string;
      systemMessage?: string;
      toolName: string;
      repeatCount: number;
      threshold: number;
      inputPreview: string;
    }
  | {
      type: 'video';
      title: string;
      systemMessage?: string;
      prompt: string;
      mode:
        | 'text_to_video'
        | 'first_frame_to_video'
        | 'reference_to_video';
      image?: string;
      size?: string;
      durationSeconds?: number;
    };
