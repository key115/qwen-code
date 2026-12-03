/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */


// 【補足】このファイルの役割: ツール実行時のエラー種別（ToolErrorType）と、その致命度判定を定義する。
// - 各ツール（read-file.ts, edit.ts, shell.ts, web-fetch.ts など）は失敗時に ToolResult.error.type
//   としてこの enum の値を返し、上位（tool-execution-lifecycle.ts / tool-use-result-builder.ts など）や
//   テレメトリがエラーを分類するのに使う。
// - 値は文字列なので、ログやテレメトリにそのまま記録でき、プロセス間でも意味が保たれる。
/**
 * A type-safe enum for tool-related errors.
 *
 * Error types are categorized as:
 * - Recoverable: LLM can self-correct (e.g., invalid params, file not found)
 * - Fatal: System-level issues that prevent continued execution (e.g., disk full, critical I/O errors)
 *
 * 日本語
 * ツール関連エラーを型安全に表す列挙型（enum）。
 *
 * エラー種別は次の 2 つに大別される:
 * - 回復可能（Recoverable）: LLM が自分で修正できるもの（例: パラメータ不正、ファイルが見つからない）
 * - 致命的（Fatal）: 実行継続を妨げるシステムレベルの問題（例: ディスク満杯、重大な I/O エラー）
 *
 * 【補足】TypeScript の文字列 enum は Java の enum に近いが、各メンバーは単なる文字列値
 * （例: ToolErrorType.FILE_NOT_FOUND === 'file_not_found'）として扱われる。
 */
export enum ToolErrorType {
  POLICY_VIOLATION = 'policy_violation',
  /**
   * General tool execution failure (e.g. file system error, API error).
   *
   * 日本語
   * 汎用的なツール実行失敗（例: ファイルシステムエラー、API エラー）。
   * 【注意: 実装との差異】この JSDoc は位置的に直後の INVALID_TOOL_PARAMS ではなく
   * EXECUTION_FAILED の説明と思われる（コメント位置がずれている）。
   */
  // General Errors
  // 汎用エラー
  INVALID_TOOL_PARAMS = 'invalid_tool_params',
  UNKNOWN = 'unknown',
  UNHANDLED_EXCEPTION = 'unhandled_exception',
  TOOL_NOT_REGISTERED = 'tool_not_registered',
  EXECUTION_FAILED = 'execution_failed',

  // File System Errors
  // ファイルシステム関連のエラー
  FILE_NOT_FOUND = 'file_not_found',
  FILE_WRITE_FAILURE = 'file_write_failure',
  READ_CONTENT_FAILURE = 'read_content_failure',
  ATTEMPT_TO_CREATE_EXISTING_FILE = 'attempt_to_create_existing_file',
  FILE_TOO_LARGE = 'file_too_large',
  PERMISSION_DENIED = 'permission_denied',
  NO_SPACE_LEFT = 'no_space_left',
  TARGET_IS_DIRECTORY = 'target_is_directory',
  FILE_UNEXPECTEDLY_MODIFIED = 'file_unexpectedly_modified',
  FILE_NOT_TEXT = 'file_not_text',
  PATH_NOT_IN_WORKSPACE = 'path_not_in_workspace',
  SEARCH_PATH_NOT_FOUND = 'search_path_not_found',
  SEARCH_PATH_NOT_A_DIRECTORY = 'search_path_not_a_directory',

  // Edit-specific Errors
  // 編集（Edit ツール）固有のエラー
  EDIT_PREPARATION_FAILURE = 'edit_preparation_failure',
  EDIT_NO_OCCURRENCE_FOUND = 'edit_no_occurrence_found',
  EDIT_EXPECTED_OCCURRENCE_MISMATCH = 'edit_expected_occurrence_mismatch',
  EDIT_NO_CHANGE = 'edit_no_change',
  EDIT_NO_CHANGE_LLM_JUDGEMENT = 'edit_no_change_llm_judgement',

  // Settings validation
  // 設定値の検証エラー
  SETTINGS_VALIDATION_FAILED = 'settings_validation_failed',

  // Glob-specific Errors
  // Glob ツール固有のエラー
  GLOB_EXECUTION_ERROR = 'glob_execution_error',

  // Grep-specific Errors
  // Grep ツール固有のエラー
  GREP_EXECUTION_ERROR = 'grep_execution_error',

  // MCP-specific Errors
  // MCP（Model Context Protocol）ツール固有のエラー
  MCP_TOOL_ERROR = 'mcp_tool_error',

  // Memory-specific Errors
  // メモリツール固有のエラー
  MEMORY_TOOL_EXECUTION_ERROR = 'memory_tool_execution_error',

  // Shell errors
  // シェル実行のエラー
  SHELL_EXECUTE_ERROR = 'shell_execute_error',

  // WebFetch-specific Errors
  // WebFetch ツール固有のエラー
  WEB_FETCH_NO_URL_IN_PROMPT = 'web_fetch_no_url_in_prompt',
  WEB_FETCH_FALLBACK_FAILED = 'web_fetch_fallback_failed',
  WEB_FETCH_PROCESSING_ERROR = 'web_fetch_processing_error',

  // WebSearch-specific Errors
  // WebSearch ツール固有のエラー
  WEB_SEARCH_FAILED = 'web_search_failed',

  // ImageSearch-specific Errors
  // 画像検索（ImageSearch）固有のエラー
  IMAGE_SEARCH_FAILED = 'image_search_failed',

  // ImageGen-specific Errors
  // 画像生成（ImageGen）固有のエラー
  IMAGE_GEN_FAILED = 'image_gen_failed',
  IMAGE_GEN_BACKEND_FAILED = 'image_gen_backend_failed',
  IMAGE_GEN_CONTENT_SAFETY_REJECTED = 'image_gen_content_safety_rejected',
  IMAGE_GEN_INVALID_RESPONSE = 'image_gen_invalid_response',
  IMAGE_GEN_SESSION_CONTEXT_INVALID = 'image_gen_session_context_invalid',

  // VideoGen-specific Errors
  // 動画生成（VideoGen）固有のエラー
  VIDEO_GEN_FAILED = 'video_gen_failed',

  // Hook-specific Errors
  // フック固有のエラー（フックが実行停止を要求した場合）
  STOP_EXECUTION = 'stop_execution',
}

/**
 * Determines if a tool error type should be treated as fatal.
 *
 * Fatal errors are system-level issues that indicate the environment is in a bad state
 * and continued execution is unlikely to succeed. These include:
 * - Disk space issues (NO_SPACE_LEFT)
 *
 * Non-fatal errors are issues the LLM can potentially recover from by:
 * - Correcting invalid parameters (INVALID_TOOL_PARAMS)
 * - Trying different files (FILE_NOT_FOUND)
 * - Respecting security boundaries (PATH_NOT_IN_WORKSPACE, PERMISSION_DENIED)
 * - Using different tools or approaches
 *
 * 日本語
 * ツールのエラー種別を致命的（fatal）として扱うべきかを判定する。
 *
 * 致命的エラーとは、環境自体が不健全な状態にあり、実行を続けても成功しそうにない
 * システムレベルの問題を指す。現状は次のみ:
 * - ディスク容量不足（NO_SPACE_LEFT）
 *
 * 致命的でないエラーは、LLM が次のような方法で回復できる可能性がある:
 * - 不正なパラメータを修正する（INVALID_TOOL_PARAMS）
 * - 別のファイルを試す（FILE_NOT_FOUND）
 * - セキュリティ境界を尊重する（PATH_NOT_IN_WORKSPACE, PERMISSION_DENIED）
 * - 別のツールや別のアプローチを使う
 *
 * 【補足】errorType が未指定（undefined / 空文字）の場合は false（回復可能扱い）を返す。
 * 現時点で packages 配下の本番コードからの呼び出しは見当たらない（エクスポートのみ）。
 *
 * （errorType: 判定対象のツールエラー種別）
 * （戻り値: CLI を終了させるべきなら true、回復可能なら false）
 * @param errorType - The tool error type to check
 * @returns true if the error should cause the CLI to exit, false if it's recoverable
 */
export function isFatalToolError(errorType?: string): boolean {
  if (!errorType) {
    return false;
  }

  const fatalErrors = new Set<string>([ToolErrorType.NO_SPACE_LEFT]);

  return fatalErrors.has(errorType);
}
