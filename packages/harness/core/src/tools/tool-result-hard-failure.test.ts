/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: tool-result-hard-failure.ts のテスト。ツール結果のエラーが
// 「ハード失敗（hard failure: 製品としての本当の失敗）」かどうかを分類する isHardToolFailure() と、
// その判定を結果オブジェクトに付ける attachIsHardFailure() を検証する。
// ツール実行の挙動自体は変えない。モデルには is_error として伝えて自己回復させるエラー
// （引数ミス・ファイルが無い・権限拒否など）でも、報告/表示上はハード失敗に数えない、という区別のため。
// 主な呼び出し元: packages/harness/core/src/tool-executor/streaming/tool-call-runner.ts。
import { describe, expect, it } from 'vitest';
import { ToolErrorType } from './tool-error.js';
import {
  attachIsHardFailure,
  isHardToolFailure,
} from './tool-result-hard-failure.js';

describe('tool result hard failure classification', () => {
  it.each([
    ToolErrorType.INVALID_TOOL_PARAMS,
    ToolErrorType.FILE_UNEXPECTEDLY_MODIFIED,
    ToolErrorType.PATH_NOT_IN_WORKSPACE,
    ToolErrorType.PERMISSION_DENIED,
    ToolErrorType.POLICY_VIOLATION,
    ToolErrorType.FILE_NOT_FOUND,
    ToolErrorType.STOP_EXECUTION,
    ToolErrorType.EDIT_PREPARATION_FAILURE,
    ToolErrorType.GLOB_EXECUTION_ERROR,
    ToolErrorType.GREP_EXECUTION_ERROR,
    ToolErrorType.WEB_FETCH_NO_URL_IN_PROMPT,
    ToolErrorType.IMAGE_GEN_CONTENT_SAFETY_REJECTED,
  // 【補足】↑ モデルがやり直せるエラーやポリシーによる拒否は、ハード失敗ではない。
  ])('marks recoverable or policy error %s as non-hard', (errorType) => {
    expect(isHardToolFailure(errorType, 'tool feedback')).toBe(false);
  });

  it.each([
    'pdftoppm is not installed.',
    'Page extraction requires poppler-utils.',
    'Reading full PDFs is not supported with the current configuration.',
    'This tool cannot read binary files.',
  // 【補足】↑ READ_CONTENT_FAILURE でも、既知の「仕様上読めない」ケース（PDF ツール未導入・バイナリ等）は
  // メッセージ文言で判定してハード失敗から除外する。
  ])('marks known read boundary "%s" as non-hard', (message) => {
    expect(isHardToolFailure(ToolErrorType.READ_CONTENT_FAILURE, message)).toBe(
      false,
    );
  });

  it.each([
    ToolErrorType.UNHANDLED_EXCEPTION,
    ToolErrorType.EXECUTION_FAILED,
    ToolErrorType.NO_SPACE_LEFT,
    ToolErrorType.FILE_WRITE_FAILURE,
    ToolErrorType.SHELL_EXECUTE_ERROR,
    ToolErrorType.WEB_FETCH_PROCESSING_ERROR,
    ToolErrorType.WEB_SEARCH_FAILED,
    ToolErrorType.IMAGE_SEARCH_FAILED,
    ToolErrorType.IMAGE_GEN_FAILED,
    ToolErrorType.IMAGE_GEN_BACKEND_FAILED,
    ToolErrorType.IMAGE_GEN_INVALID_RESPONSE,
    ToolErrorType.IMAGE_GEN_SESSION_CONTEXT_INVALID,
  // 【補足】↑ 想定外の例外、実行失敗、ディスク容量不足、外部サービスの失敗などはハード失敗。
  ])('marks hard error %s as hard failure', (errorType) => {
    expect(isHardToolFailure(errorType, 'boom')).toBe(true);
  });

  // 【補足】分類できないエラーは安全側（ハード失敗）に倒して見落とさないようにする。
  it('defaults unknown errors to hard failure', () => {
    expect(isHardToolFailure(undefined, 'unknown')).toBe(true);
    expect(isHardToolFailure(ToolErrorType.UNKNOWN, 'unknown')).toBe(true);
  });

  // 【補足】結果がオブジェクトならプロパティを追加、undefined なら新規オブジェクト、
  // プリミティブ（文字列等）なら { value, isHardFailure } に包む。
  it('attaches isHardFailure to object, missing, and primitive results', () => {
    expect(attachIsHardFailure({ existing: true }, false)).toEqual({
      existing: true,
      isHardFailure: false,
    });
    expect(attachIsHardFailure(undefined, true)).toEqual({
      isHardFailure: true,
    });
    expect(attachIsHardFailure('raw result', false)).toEqual({
      value: 'raw result',
      isHardFailure: false,
    });
  });
});
