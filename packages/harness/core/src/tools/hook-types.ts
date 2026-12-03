/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Hook lifecycle result types for the tool execution pipeline.
 *
 * Three hook points with structured result interfaces:
 * - PreToolUse:  modify input, override permission, inject context, stop
 * - PostToolUse: modify output, blocking error, inject context
 * - PostToolUseFailure: error recovery, enhanced error messages
 *
 * These types bridge the existing HookSystem (which fires events and
 * returns DefaultHookOutput/PreToolUseHookOutput) with the structured
 * lifecycle pipeline in tool-execution-lifecycle.ts.
 *
 * 日本語
 * ツール実行パイプラインにおけるフック（hook）のライフサイクル結果型。
 *
 * 構造化された結果インターフェースを持つ 3 つのフックポイント:
 * - PreToolUse:  ツール実行前。入力の書き換え、権限判定の上書き、コンテキスト注入、停止
 * - PostToolUse: ツール実行後。出力の書き換え、ブロッキングエラー、コンテキスト注入
 * - PostToolUseFailure: ツール失敗時。エラーからの回復、より詳しいエラーメッセージ
 *
 * これらの型は、既存の HookSystem（イベントを発火し DefaultHookOutput/PreToolUseHookOutput を
 * 返す）と、tool-execution-lifecycle.ts の構造化ライフサイクルパイプラインを橋渡しする。
 *
 * 【補足】このファイルの役割: 型定義のみ（実行コードなし）。フックとは、ユーザーが設定した
 * 外部コマンド等をツール実行の前後に差し込む仕組み（Claude Code の hooks と同様）。
 * 主な利用箇所: tool-hooks.ts（フック出力をこれらの型に変換）、tool-execution-lifecycle.ts
 * （結果に応じて実行を継続・中断・置換）、tool-use-result-builder.ts。
 */

import type { ToolResult } from './tools.js';

// ---------------------------------------------------------------------------
// Hook permission
// （フックによる権限判定）
// ---------------------------------------------------------------------------

/**
 * Permission decisions a hook can make. Maps to a subset of HookDecision
 * from hooks/types.ts, constrained to the values meaningful for tool
 * permission resolution.
 *
 * - `'allow'` — Hook explicitly permits execution.
 * - `'deny'`  — Hook explicitly blocks execution (highest priority).
 * - `'ask'`   — Hook requests user confirmation.
 * - `'none'`  — Hook has no opinion; fall through to the permission pipeline.
 *
 * 日本語
 * フックが下せる権限判定。hooks/types.ts の HookDecision のうち、ツールの権限解決に
 * 意味のある値だけに絞ったもの。
 *
 * - `'allow'` — フックが実行を明示的に許可する。
 * - `'deny'`  — フックが実行を明示的にブロックする（最優先）。
 * - `'ask'`   — フックがユーザーへの確認を求める。
 * - `'none'`  — フックは意見なし。通常の権限パイプラインに判断を委ねる。
 */
export type HookPermissionResult = 'allow' | 'deny' | 'ask' | 'none';

// ---------------------------------------------------------------------------
// PreToolUse
// （ツール実行前フック）
// ---------------------------------------------------------------------------

/**
 * Structured result from evaluating PreToolUse hooks.
 *
 * Produced by translating the existing DefaultHookOutput / PreToolUseHookOutput
 * into a typed shape that the lifecycle pipeline can consume.
 *
 * 日本語
 * PreToolUse フックを評価した結果を構造化したもの。
 * 既存の DefaultHookOutput / PreToolUseHookOutput を、ライフサイクルパイプラインが
 * 扱える型付きの形に変換して作られる。
 */
export interface PreToolUseHookResult {
  /**
   * Hook's permission decision for this tool invocation.
   * When undefined, treated as `'none'` (no opinion).
   *
   * 日本語
   * このツール呼び出しに対するフックの権限判定。undefined の場合は `'none'`（意見なし）として扱う。
   */
  hookPermissionResult?: HookPermissionResult;

  /**
   * Modified tool input parameters. When present, the lifecycle pipeline
   * should rebuild the invocation with these parameters.
   *
   * 日本語
   * フックが書き換えたツール入力パラメータ。存在する場合、パイプラインはこのパラメータで
   * ツール呼び出し（invocation）を作り直す。
   */
  hookUpdatedInput?: Record<string, unknown>;

  /**
   * Additional context string to inject into the LLM conversation
   * after the tool result.
   *
   * 日本語
   * ツール結果の後ろに LLM の会話へ注入する追加コンテキスト文字列。
   */
  additionalContext?: string;

  /**
   * When true, prevents the LLM conversation from continuing after
   * this tool result (different from `stop` which halts the session).
   *
   * 日本語
   * true の場合、このツール結果の後で LLM の会話を続けさせない
   * （セッション自体を停止する `stop` とは異なる）。
   */
  preventContinuation?: boolean;

  /** When true, requests termination of the entire agent session. （true の場合、エージェントのセッション全体の終了を要求する） */
  stop?: boolean;

  /**
   * Human-readable reason for deny/stop decisions.
   *
   * 日本語
   * deny/stop 判定の理由（人間が読める文章）。
   */
  reason?: string;
}

// ---------------------------------------------------------------------------
// PostToolUse
// （ツール実行後フック）
// ---------------------------------------------------------------------------

/**
 * Structured result from evaluating PostToolUse hooks.
 *
 * 日本語
 * PostToolUse フックを評価した結果を構造化したもの。
 */
export interface PostToolUseHookResult {
  /**
   * Modified semantic tool output. When present, replaces the original model,
   * transcript, and host-facing tool result projections.
   *
   * 日本語
   * 書き換え後の（意味上の）ツール出力。存在する場合、モデル向け・トランスクリプト（会話記録）向け・
   * ホスト（UI 等）向けの各ツール結果表現をすべてこれで置き換える。
   * 【補足】型が unknown なのは、ツールごとに出力の形が異なるため（Java の Object に近いが、
   * 使う前に型の絞り込みが必須）。
   */
  updatedToolOutput?: unknown;

  /**
   * A blocking error message. When present, the tool result is
   * replaced with an error containing this message.
   *
   * 日本語
   * ブロッキングエラーのメッセージ。存在する場合、ツール結果はこのメッセージを含むエラーに置き換えられる。
   */
  blockingError?: string;

  /**
   * Additional context strings to inject into the LLM conversation.
   * Each string is wrapped in <hook_context> tags.
   *
   * 日本語
   * LLM の会話に注入する追加コンテキスト文字列の配列。各文字列は <hook_context> タグで囲まれる。
   */
  additionalContexts?: string[];

  /**
   * When true, requests that the entire agent session be stopped.
   *
   * 日本語
   * true の場合、エージェントのセッション全体の停止を要求する。
   */
  stop?: boolean;

  /**
   * Human-readable reason for stop/blocking decisions.
   *
   * 日本語
   * stop/ブロック判定の理由（人間が読める文章）。
   */
  reason?: string;
}

// ---------------------------------------------------------------------------
// PostToolUseFailure
// （ツール失敗時フック）
// ---------------------------------------------------------------------------

/**
 * Structured result from evaluating PostToolUseFailure hooks.
 *
 * When a tool execution fails (throws or returns an error), this hook
 * point gives hooks a chance to recover or enhance the error.
 *
 * 日本語
 * PostToolUseFailure フックを評価した結果を構造化したもの。
 * ツール実行が失敗した（例外を投げた、またはエラーを返した）とき、このフックポイントで
 * フックがエラーから回復したり、エラー内容を補強したりできる。
 */
export interface PostToolUseFailureHookResult {
  /**
   * A fully recovered ToolResult. When present, replaces the error
   * entirely — the pipeline treats execution as successful.
   *
   * 日本語
   * 完全に回復した ToolResult。存在する場合はエラーを丸ごと置き換え、パイプラインは
   * 実行が成功したものとして扱う。
   */
  recoveredResult?: ToolResult;

  /**
   * Enhanced error message. When present, replaces the original
   * error message with a more informative one.
   *
   * 日本語
   * 補強されたエラーメッセージ。存在する場合、元のエラーメッセージをより詳しいものに置き換える。
   */
  enhancedError?: string;

  /**
   * Additional context strings to inject into the conversation
   * after the failure result, mirroring PostToolUseHookResult.
   *
   * 日本語
   * 失敗結果の後ろに会話へ注入する追加コンテキスト文字列（PostToolUseHookResult と同じ扱い）。
   */
  additionalContexts?: string[];
}
