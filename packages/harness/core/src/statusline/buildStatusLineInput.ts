/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { PermissionMode } from '../permissions/manager/decision/index.js';
import type { StatusLineCommandInput } from './types.js';

// 【補足】このファイルの役割:
// ユーザーが settings.json の `statusLine.command` に設定した外部スクリプト（ステータスライン用コマンド）へ
// 標準入力（stdin）経由で渡す JSON オブジェクトを組み立てる純粋関数を提供する。
// 主な呼び出し元は packages/harness/cli/src/ui/components/StatusLine.tsx。
// 組み立てた値は executeStatusLineCommand.ts で JSON.stringify されてコマンドに渡される。
// 出力の形（フィールド名は snake_case）は types.ts の StatusLineCommandInput で定義されている。

/**
 * Parameters needed to assemble a StatusLineCommandInput.
 * This keeps the function independent of any specific UI framework.
 *
 * 日本語
 * StatusLineCommandInput を組み立てるのに必要なパラメータ。
 * こうして引数をプレーンなオブジェクトにまとめることで、この関数を特定の UI フレームワーク
 * （Ink/React など）に依存させずに済む。
 * 【補足】フィールド名は TypeScript 側の慣習どおり camelCase。出力側（外部スクリプト向け JSON）は
 * snake_case なので、この関数が名前の変換役も兼ねている。`?` 付きは省略可能（Java の null 許容に近い）。
 */
export interface BuildStatusLineInputParams {
  sessionId: string;
  sessionName?: string;
  cwd: string;
  transcriptPath?: string;
  permissionMode?: PermissionMode;
  projectDir: string;
  /** Accepts the readonly array returned by `WorkspaceContext.getDirectories()`. （`WorkspaceContext.getDirectories()` が返す読み取り専用配列をそのまま受け取れるよう readonly にしている） */
  addedDirs?: readonly string[];
  modelId: string;
  modelDisplayName: string;
  version?: string;
  totalLinesAdded?: number;
  totalLinesRemoved?: number;
  totalInputTokens?: number;
  totalOutputTokens?: number;
  contextWindowSize?: number;
  usedPercentage?: number | null;
  remainingPercentage?: number | null;
  vimMode?: string;
  agentName?: string;
  worktree?: StatusLineCommandInput['worktree'];
}

/**
 * Assembles the rich JSON object that gets piped to the user's statusline command on stdin.
 *
 * 日本語
 * ユーザーのステータスラインコマンドへ stdin で流し込む、情報量の多い JSON オブジェクトを組み立てる。
 * 【補足】値が無いフィールドは「空文字や 0 を入れる」のではなく「キーごと省略する」方針
 * （types.ts の StatusLineCommandInput の説明を参照）。そのため下記のように
 * `...(条件 && { key: value })` というスプレッド構文を多用している。
 * 条件が falsy なら `...false` となり何も追加されず、truthy ならそのオブジェクトのキーが展開される。
 * Java でいえば「if (値 != null) map.put(key, 値)」を式の中で書いているイメージ。
 */
export function buildStatusLineInput(
  params: BuildStatusLineInputParams,
): StatusLineCommandInput {
  const input: StatusLineCommandInput = {
    session_id: params.sessionId,
    ...(params.sessionName && { session_name: params.sessionName }),
    cwd: params.cwd,
    ...(params.transcriptPath && { transcript_path: params.transcriptPath }),
    ...(params.permissionMode && { permission_mode: params.permissionMode }),
    model: {
      id: params.modelId,
      display_name: params.modelDisplayName,
    },
    workspace: {
      current_dir: params.cwd,
      project_dir: params.projectDir,
      ...(params.addedDirs &&
        params.addedDirs.length > 0 && { added_dirs: [...params.addedDirs] }),
    },
    ...(params.version && { version: params.version }),
  };

  // Cost / diff stats
  // コスト / 差分の統計（追加・削除した行数）
  // 【補足】どちらか一方でも値があればブロックを出力し、欠けている側は 0 で埋める。
  if (
    params.totalLinesAdded !== undefined ||
    params.totalLinesRemoved !== undefined
  ) {
    input.cost = {
      total_lines_added: params.totalLinesAdded ?? 0,
      total_lines_removed: params.totalLinesRemoved ?? 0,
    };
  }

  // Context window
  // コンテキストウィンドウ（LLM に渡せるトークン量の上限と使用状況）
  // 【補足】ウィンドウサイズが分からないと使用率に意味がないため、サイズがある時だけ出力する。
  // 使用率が未計算の場合は undefined ではなく明示的に null を入れる（型定義でも null を許容）。
  if (params.contextWindowSize !== undefined) {
    input.context_window = {
      total_input_tokens: params.totalInputTokens,
      total_output_tokens: params.totalOutputTokens,
      context_window_size: params.contextWindowSize,
      used_percentage: params.usedPercentage ?? null,
      remaining_percentage: params.remainingPercentage ?? null,
    };
  }

  // Vim mode
  // Vim モード（入力欄の vim キーバインド有効時の NORMAL/INSERT などの状態）
  if (params.vimMode) {
    input.vim = { mode: params.vimMode };
  }

  // Agent
  // エージェント名（サブエージェント等で動作している場合）
  if (params.agentName) {
    input.agent = { name: params.agentName };
  }

  // Worktree
  // Git worktree で作業しているセッションの情報
  if (params.worktree) {
    input.worktree = params.worktree;
  }

  return input;
}
