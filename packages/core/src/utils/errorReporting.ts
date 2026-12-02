/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content } from '@google/genai';
import { createDebugLogger } from './debugLogger.js';

// 【補足】このファイルの役割: LLM 呼び出しなどで起きたエラーを、文脈の「要約」と共に
// デバッグログへ ERROR として記録する。会話履歴などの中身そのものは記録せず、
// 配列なら件数、オブジェクトならキー名（最大 20 個）だけを残すことで、機微な内容のログ流出と肥大化を防ぐ。
// 主な呼び出し元: packages/core/src/core/client.ts、packages/core/src/core/turn.ts、
// packages/core/src/core/baseLlmClient.ts、packages/core/src/agents/runtime/agent-core.ts。
const debugLogger = createDebugLogger('ERROR_REPORT');

// 【補足】ログに書き出すレポートの JSON 構造。
interface ErrorReportData {
  error: { message: string; stack?: string } | { message: string };
  contextSummary?: unknown;
  additionalInfo?: Record<string, unknown>;
}

// 【補足】contextAlreadySummarized が true なら、呼び出し側で要約済みとみなして context をそのまま記録する。
interface ReportErrorOptions {
  contextAlreadySummarized?: boolean;
}

type ContextSummary =
  | { kind: 'array'; itemCount: number }
  | { kind: 'object'; keys: string[] }
  | { kind: string };

function summarizeContext(context: unknown): ContextSummary {
  if (Array.isArray(context)) {
    return { kind: 'array', itemCount: context.length };
  }
  if (context && typeof context === 'object') {
    return {
      kind: 'object',
      keys: Object.keys(context).slice(0, 20),
    };
  }
  return { kind: typeof context };
}

/**
 * Generates an error report and writes it to the debug log.
 * @param error The error object.
 * @param baseMessage The base message describing the error context.
 * @param context The relevant context (e.g., chat history, request contents).
 * @param type A string to identify the type of error (e.g., 'startChat', 'generateJson-api').
 *
 * 日本語
 * エラーレポートを生成し、デバッグログに書き込む。
 * error はエラーオブジェクト、baseMessage はエラーの文脈を説明する基本メッセージ、
 * context は関連する文脈（例: チャット履歴、リクエスト内容）、type はエラー種別を識別する文字列
 * （例: 'startChat', 'generateJson-api'）。
 *
 * 【補足】処理の流れ:
 * 1. error を { message, stack? } に正規化する（Error 以外の throw 値にも対応）。
 * 2. context があれば summarizeContext で要約する（中身は記録しない）。
 * 3. 「baseMessage [type]」というラベルと整形 JSON をデバッグログに ERROR で出力する。
 * async だが内部で await はなく、ログ書き込み自体も非同期の撃ちっぱなし。
 */
export async function reportError(
  error: Error | unknown,
  baseMessage: string,
  context?: Content[] | Record<string, unknown> | unknown[],
  type = 'general',
  options?: ReportErrorOptions,
): Promise<void> {
  let errorToReport: { message: string; stack?: string };
  if (error instanceof Error) {
    errorToReport = { message: error.message, stack: error.stack };
  } else if (
    typeof error === 'object' &&
    error !== null &&
    'message' in error
  ) {
    errorToReport = {
      message: String((error as { message: unknown }).message),
    };
  } else {
    errorToReport = { message: String(error) };
  }

  const reportContent: ErrorReportData = { error: errorToReport };

  if (context) {
    reportContent.contextSummary = options?.contextAlreadySummarized
      ? context
      : summarizeContext(context);
  }

  const reportLabel = `${baseMessage} [${type}]`;
  const stringifiedReportContent = JSON.stringify(reportContent, null, 2);

  // Write to debug log instead of separate file
  // 別ファイルではなくデバッグログに書き込む
  debugLogger.error(reportLabel, stringifiedReportContent);
}
