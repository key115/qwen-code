/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */


// 【補足】このファイルの役割: ツール結果が「製品として本当の失敗（hard failure）」かを分類する。
// - LLM には is_error=true として伝えてモデルに自己修正させるエラー（例: パラメータ間違い）でも、
//   製品のレポート・表示上は「想定内の失敗」なので hard failure ではない、という区別をつける。
// - 呼び出し元: packages/harness/core/src/tool-executor/streaming/tool-call-runner.ts、
//   tool-result-conversion.ts、streaming-tool-executor.ts、tool-execution-summary.ts。
import { ToolErrorType } from './tool-error.js';

/**
 * Qhub-facing hard failure classification for tool results.
 *
 * This intentionally does not change tool execution semantics. A tool result
 * may still be `is_error=true` for model recovery while not being a product
 * hard failure for reporting/display.
 *
 * 日本語
 * Qhub 向けの、ツール結果の hard failure（深刻な失敗）分類。
 *
 * これは意図的にツール実行の意味（挙動）を変えない。ツール結果は、モデルが回復できるよう
 * `is_error=true` のままでありながら、報告・表示の上では製品の hard failure ではない、ということがありうる。
 *
 * 【補足】判定ルール:
 * - false（hard failure ではない）: パラメータ不正・ファイルが見つからない・編集対象なし・権限/ポリシー拒否など、
 *   モデルの入力やユーザーの判断に起因する「想定内」のエラー。
 * - READ_CONTENT_FAILURE: 既知の環境要因（pdftoppm 未インストール、バイナリファイル等）なら false、それ以外は true。
 * - true: 未処理例外・未登録ツール・書き込み失敗・シェル/MCP エラーなど。未知の種別（default）や
 *   errorType 未指定も安全側に倒して true とする。
 */
export function isHardToolFailure(
  errorType: ToolErrorType | undefined,
  message: string,
): boolean {
  switch (errorType) {
    case ToolErrorType.INVALID_TOOL_PARAMS:
    case ToolErrorType.FILE_UNEXPECTEDLY_MODIFIED:
    case ToolErrorType.ATTEMPT_TO_CREATE_EXISTING_FILE:
    case ToolErrorType.FILE_NOT_FOUND:
    case ToolErrorType.SEARCH_PATH_NOT_FOUND:
    case ToolErrorType.SEARCH_PATH_NOT_A_DIRECTORY:
    case ToolErrorType.FILE_TOO_LARGE:
    case ToolErrorType.TARGET_IS_DIRECTORY:
    case ToolErrorType.EDIT_NO_OCCURRENCE_FOUND:
    case ToolErrorType.EDIT_EXPECTED_OCCURRENCE_MISMATCH:
    case ToolErrorType.EDIT_NO_CHANGE:
    case ToolErrorType.EDIT_NO_CHANGE_LLM_JUDGEMENT:
    case ToolErrorType.EDIT_PREPARATION_FAILURE:
    case ToolErrorType.PATH_NOT_IN_WORKSPACE:
    case ToolErrorType.PERMISSION_DENIED:
    case ToolErrorType.POLICY_VIOLATION:
    case ToolErrorType.SETTINGS_VALIDATION_FAILED:
    case ToolErrorType.GLOB_EXECUTION_ERROR:
    case ToolErrorType.GREP_EXECUTION_ERROR:
    case ToolErrorType.WEB_FETCH_NO_URL_IN_PROMPT:
    case ToolErrorType.IMAGE_GEN_CONTENT_SAFETY_REJECTED:
    case ToolErrorType.STOP_EXECUTION:
      return false;

    case ToolErrorType.READ_CONTENT_FAILURE:
      return !isKnownNonHardReadFailure(message);

    case ToolErrorType.UNHANDLED_EXCEPTION:
    case ToolErrorType.TOOL_NOT_REGISTERED:
    case ToolErrorType.EXECUTION_FAILED:
    case ToolErrorType.NO_SPACE_LEFT:
    case ToolErrorType.FILE_WRITE_FAILURE:
    case ToolErrorType.SHELL_EXECUTE_ERROR:
    case ToolErrorType.MCP_TOOL_ERROR:
      return true;

    default:
      return true;
  }
}

// 【補足】ツール結果（toolUseResult）に isHardFailure フラグを付けた新しい値を返す。
// 元の値は書き換えない（スプレッド構文でコピー）。
// - オブジェクトなら { ...元の値, isHardFailure }
// - undefined なら { isHardFailure }
// - それ以外（配列・文字列など）なら { value: 元の値, isHardFailure } に包む
export function attachIsHardFailure(
  toolUseResult: unknown,
  isHardFailure: boolean,
): unknown {
  if (
    toolUseResult &&
    typeof toolUseResult === 'object' &&
    !Array.isArray(toolUseResult)
  ) {
    return {
      ...toolUseResult,
      isHardFailure,
    };
  }

  if (toolUseResult === undefined) {
    return { isHardFailure };
  }

  return {
    value: toolUseResult,
    isHardFailure,
  };
}

// 【補足】READ_CONTENT_FAILURE のうち、環境やファイル種別に起因する既知の失敗かをメッセージ文言で判定する。
// 例: PDF 変換ツール（pdftoppm / poppler）が無い、バイナリファイルは読めない、など。
function isKnownNonHardReadFailure(message: string): boolean {
  const lower = message.toLowerCase();
  return (
    lower.includes('pdftoppm') ||
    lower.includes('poppler') ||
    lower.includes('not installed') ||
    lower.includes('not supported with the current configuration') ||
    lower.includes('cannot read binary files')
  );
}
