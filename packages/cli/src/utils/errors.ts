/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SubscriptionQuotaTranslator } from '@qwen-code/qwen-code-core/utils/subscription-quota.js';
import type { Config } from '@qwen-code/qwen-code-core';
import {
  OutputFormat,
  JsonFormatter,
  parseAndFormatApiError,
  FatalTurnLimitedError,
  FatalCancellationError,
  FatalBudgetExceededError,
  ToolErrorType,
  createDebugLogger,
  stripAnsiAndControl,
} from '@qwen-code/qwen-code-core';
import type { BudgetExceeded } from './runBudget.js';
import { runExitCleanup } from './cleanup.js';
import { writeStderrLine } from './stdioHelpers.js';

const debugLogger = createDebugLogger('CLI_ERRORS');

/**
 * Marker thrown when a producer has already formatted and reported an error
 * through the active output path — the downstream `handleError` should
 * propagate the exit code without printing or reformatting it again.
 *
 * The non-interactive runner uses this when an upstream API error event
 * arrives mid-stream: it formats with parseAndFormatApiError, reports it,
 * and then throws. Without this marker, handleError would call
 * parseAndFormatApiError a second time on the (now formatted) Error.message,
 * yielding "[API Error: [API Error: ...]]" plus a duplicate stderr line.
 *
 * 日本語
 * 生成側が使用中の出力経路ですでにエラーを整形して報告したときに投げる目印。
 * 後続の `handleError` は、同じエラーを出力し直したり整形し直したりせず終了コードを伝える。
 * 非対話の実行中、上流 API のエラーイベントがストリームの途中に届くと、
 * parseAndFormatApiError で整形して出力し、この例外を投げる。
 * この目印がないと、handleError がすでに整形した Error.message を再度
 * parseAndFormatApiError に渡し、"[API Error: [API Error: ...]]" と標準エラーの重複行が出る。
 */
export class AlreadyReportedError extends Error {
  /** Exit code to surface — defaults to 1 for generic upstream failures. （伝える終了コード。上流での一般的な失敗は既定で 1。） */
  exitCode: number;

  constructor(message: string, exitCode = 1) {
    super(message);
    this.name = 'AlreadyReportedError';
    this.exitCode = exitCode;
  }
}

export function getErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }

  // Handle objects with message property (error-like objects)
  //
  // 日本語
  // message プロパティを持つ、エラーに似たオブジェクトを扱う。
  if (
    error !== null &&
    typeof error === 'object' &&
    'message' in error &&
    typeof (error as { message: unknown }).message === 'string'
  ) {
    return (error as { message: string }).message;
  }

  // Handle plain objects by stringifying them
  //
  // 日本語
  // 通常のオブジェクトは文字列化する。
  if (error !== null && typeof error === 'object') {
    try {
      const stringified = JSON.stringify(error);
      // JSON.stringify can return undefined for objects with toJSON() returning undefined
      //
      // 日本語
      // toJSON() が undefined を返すオブジェクトでは、JSON.stringify も undefined を返すことがある。
      return stringified ?? String(error);
    } catch {
      // If JSON.stringify fails (circular reference, etc.), fall back to String
      //
      // 日本語
      // 循環参照などで JSON.stringify が失敗した場合は String に切り替える。
      return String(error);
    }
  }

  return String(error);
}

interface ErrorWithCode extends Error {
  exitCode?: number;
  code?: string | number;
  status?: string | number;
}

/**
 * Extracts the appropriate error code from an error object.
 *
 * 日本語
 * エラーオブジェクトから適切なエラーコードを取り出す。
 */
function extractErrorCode(error: unknown): string | number {
  const errorWithCode = error as ErrorWithCode;

  // Prioritize exitCode for FatalError types, fall back to other codes
  //
  // 日本語
  // FatalError 系では exitCode を優先し、なければほかのコードを使う。
  if (typeof errorWithCode.exitCode === 'number') {
    return errorWithCode.exitCode;
  }
  if (errorWithCode.code !== undefined) {
    return errorWithCode.code;
  }
  if (errorWithCode.status !== undefined) {
    return errorWithCode.status;
  }

  return 1; // Default exit code（既定の終了コード）
}

/**
 * Converts an error code to a numeric exit code.
 *
 * 日本語
 * エラーコードを数値の終了コードに変換する。
 */
function getNumericExitCode(errorCode: string | number): number {
  return typeof errorCode === 'number' ? errorCode : 1;
}

/**
 * Drains pending cleanup before terminating. Routing every "we're about
 * to die" path through here keeps async exit-side I/O (chat-recording
 * flush, telemetry shutdown, MCP disconnect) from being skipped — the
 * earlier sync writes were inherently bounded so a bare `process.exit`
 * was safe; with the async-jsonl change it is not.
 *
 * 日本語
 * 終了前に保留中の後片付けをすべて実行する。すべての終了経路がここを通ることで、
 * 会話記録の書き出し、テレメトリの終了、MCP の切断など、終了時の非同期入出力が抜けない。
 * 以前の同期書き込みは処理に区切りがあったので、直接 `process.exit` を呼べた。
 * async-jsonl に切り替えた後は、直接終了すると書き込みが失われ得る。
 */
// Guards against double-entry when two terminating paths race (e.g. SIGINT
// fires `handleCancellationError` while a stream rejection routes through
// `handleError`): only the first caller drains cleanup + exits; the second
// suspends forever in the unresolved promise and gets killed when the first
// caller's process.exit fires.
//
// 日本語
// 2 つの終了経路が競合した場合に両方が実行されるのを防ぐ。たとえば SIGINT で
// `handleCancellationError` が実行される一方、ストリームの拒否が
// `handleError` に届く場合、最初の呼び出しだけが後片付けを実行して終了する。
// 後から来た呼び出しは未解決の Promise で待機し続け、
// 最初の呼び出しが process.exit を実行した時点で終了する。
let exiting = false;

async function exitAfterCleanup(
  code: number,
  onExitCommitted?: () => void,
): Promise<never> {
  if (exiting) return new Promise<never>(() => {});
  exiting = true;
  onExitCommitted?.();
  await runExitCleanup();
  // `return` so process.exit's `never` narrows the function's terminating
  // statement — without it TS reports "function returning 'never' cannot
  // have a reachable end point" because await doesn't propagate `never`.
  //
  // 日本語
  // `return` を書くことで、process.exit の戻り値 `never` が関数の終端を示す。
  // `return` がないと、await は `never` を伝播しないので、TypeScript が
  // "function returning 'never' cannot have a reachable end point" と報告する。
  return process.exit(code);
}

/** Test-only — reset the exit-once latch between cases. （テスト専用。終了を一度に制限する状態をケース間でリセットする。） */
export function _resetExitLatchForTest(): void {
  exiting = false;
}

/**
 * Handles errors consistently for both JSON and text output formats.
 * In JSON mode, outputs formatted JSON error and exits.
 * In text mode, outputs error message and re-throws.
 *
 * 日本語
 * JSON とテキストの両出力形式でエラーを扱う。
 * JSON モードでは整形したエラーを JSON で出力して終了する。
 * テキストモードではエラーメッセージを出力し、例外を投げ直す。
 */
export async function handleError(
  error: unknown,
  config: Config,
  customErrorCode?: string | number,
  translate?: SubscriptionQuotaTranslator,
): Promise<never> {
  // Producers that already reported a formatted message (see
  // AlreadyReportedError above) should not be reprinted or reformatted here.
  // In TEXT mode this short-circuits straight to a clean re-throw; in JSON
  // mode we still emit the structured payload exactly once so machine
  // consumers don't lose the error.
  //
  // 日本語
  // 生成側が整形済みのメッセージを報告済みなら、
  // ここでは再出力や再整形を行わない。上の AlreadyReportedError を参照。
  // TEXT モードではそのまま例外を投げ直す。JSON モードでは、
  // 機械処理する利用側がエラーを受け取れるよう、
  // 構造化ペイロードを 1 回だけ送る。
  if (error instanceof AlreadyReportedError) {
    if (config.getOutputFormat() === OutputFormat.JSON) {
      const formatter = new JsonFormatter();
      const errorCode = customErrorCode ?? error.exitCode;
      const formattedError = formatter.formatError(error, errorCode);
      writeStderrLine(formattedError);
      return exitAfterCleanup(getNumericExitCode(errorCode));
    }
    await runExitCleanup();
    throw error;
  }

  const errorMessage = parseAndFormatApiError(
    error,
    config.getContentGeneratorConfig()?.authType,
    translate,
  );

  if (config.getOutputFormat() === OutputFormat.JSON) {
    const formatter = new JsonFormatter();
    const errorCode = customErrorCode ?? extractErrorCode(error);

    const formattedError = formatter.formatError(
      error instanceof Error ? error : new Error(getErrorMessage(error)),
      errorCode,
    );

    writeStderrLine(formattedError);
    return exitAfterCleanup(getNumericExitCode(errorCode));
  } else {
    writeStderrLine(errorMessage);
    // Drain queued writes before re-throwing so the unhandled rejection
    // path doesn't lose chat-recording records that are still in the queue.
    //
    // 日本語
    // 例外を投げ直す前にキュー内の書き込みを終える。
    // 未処理の拒否が起きても、キューに残っている会話記録が失われないようにする。
    await runExitCleanup();
    throw error;
  }
}

/** Longest tool name echoed to stderr in a denied-tool warning. （ツールの拒否警告で標準エラーに出すツール名の最大長。） */
const TOOL_NAME_ECHO_LIMIT = 64;

/** Longest denial reason echoed to stderr in a denied-tool warning. （ツールの拒否警告で標準エラーに出す拒否理由の最大長。） */
const DENIAL_REASON_ECHO_LIMIT = 500;

/**
 * A denial reason can be a hook's stderr or JSON `reason`, and a tool name
 * comes from the model, so neither is trusted terminal output. Collapse
 * whitespace to one line, drop terminal escapes, control and Unicode format
 * characters (bidi overrides, zero-width), and bound the length.
 *
 * 日本語
 * 拒否理由はフックの標準エラーや JSON の `reason` から、ツール名はモデルから来るため、
 * どちらも端末出力として信頼しない。空白をまとめて 1 行にし、端末のエスケープ、
 * 制御文字、Unicode の書式文字（双方向の上書きやゼロ幅文字）を除き、長さを制限する。
 */
function sanitizeForStderr(text: string, limit: number): string {
  const clean = stripAnsiAndControl(text.replace(/\s+/g, ' '))
    .replace(/\p{Cf}/gu, '')
    .trim();
  return clean.length > limit ? `${clean.slice(0, limit)}…` : clean;
}

/**
 * Handles tool execution errors specifically.
 * In JSON/STREAM_JSON mode, outputs error message to stderr only and does not exit.
 * The error will be properly formatted in the tool_result block by the adapter,
 * allowing the session to continue so the LLM can decide what to do next.
 * In text mode, outputs error message to stderr only.
 *
 *
 * 日本語
 * ツールの実行エラーを扱う。
 * JSON または STREAM_JSON モードでは、エラーメッセージを標準エラーに出すだけで終了しない。
 * アダプターが tool_result ブロックでエラーを整形するので、セッションを続けて
 * LLM が次の処理を判断できる。テキストモードではエラーメッセージを標準エラーに出すだけ。
 * @param toolName - Name of the tool that failed
 *
 * 失敗したツールの名前
 * @param toolError - The error that occurred during tool execution
 *
 * ツール実行中に発生したエラー
 * @param config - Configuration object
 *
 * 設定オブジェクト
 * @param errorCode - Optional error code
 *
 * 任意のエラーコード
 * @param resultDisplay - Optional display message for the error
 *
 * エラーの表示用メッセージ。省略可能。
 */
export function handleToolError(
  toolName: string,
  toolError: Error,
  config: Config,
  errorCode?: string | number,
  resultDisplay?: string,
  options: { approvalRequired?: boolean } = {},
): void {
  const isExecutionDenied = errorCode === ToolErrorType.EXECUTION_DENIED;
  const isNonInteractive = !config.isInteractive();
  const isTextMode = config.getOutputFormat() === OutputFormat.TEXT;

  // A denied tool call in non-interactive text mode gets one line on stderr.
  // Only a call denied for lack of approval is fixed by an approval mode; a
  // hook block, a deny rule or plan mode is not, so those report their reason.
  //
  // 日本語
  // 非対話のテキストモードでは、拒否したツール呼び出しについて標準エラーに 1 行出力する。
  // 承認モードで解消できるのは、承認がないために拒否された場合だけ。
  // フック、拒否ルール、プランモードによる拒否は解消できないので、その理由を表示する。
  if (isExecutionDenied && isNonInteractive && isTextMode) {
    const displayName = sanitizeForStderr(toolName, TOOL_NAME_ECHO_LIMIT);
    if (options.approvalRequired) {
      process.stderr.write(
        `Warning: Tool "${displayName}" requires user approval but cannot execute in non-interactive mode.\n` +
          `To enable automatic tool execution, use the -y flag (YOLO mode):\n` +
          `Example: qwen -p 'your prompt' -y\n\n`,
      );
    } else {
      const reason = sanitizeForStderr(
        resultDisplay || toolError.message,
        DENIAL_REASON_ECHO_LIMIT,
      );
      process.stderr.write(
        `Warning: Tool "${displayName}" was not run: ${reason || 'the call was denied.'}\n\n`,
      );
    }
  }

  debugLogger.error(
    `Error executing tool ${toolName}: ${resultDisplay || toolError.message}`,
  );
}

/**
 * Handles cancellation/abort signals consistently.
 *
 * 日本語
 * キャンセルと中断のシグナルを統一的に処理する。
 */
export async function handleCancellationError(
  config: Config,
  onExitCommitted?: () => void,
): Promise<never> {
  const cancellationError = new FatalCancellationError('Operation cancelled.');

  if (config.getOutputFormat() === OutputFormat.JSON) {
    const formatter = new JsonFormatter();
    const formattedError = formatter.formatError(
      cancellationError,
      cancellationError.exitCode,
    );

    writeStderrLine(formattedError);
  } else {
    writeStderrLine(cancellationError.message);
  }
  return exitAfterCleanup(cancellationError.exitCode, onExitCommitted);
}

/**
 * Handles max session turns exceeded consistently.
 *
 * When `--json-schema` is active the error gets an extra hint pointing at the
 * common reasons a structured-output run never terminated: the model never
 * called `structured_output`, the tool was denied by `permissions.deny` /
 * `--exclude-tools`, or the schema is unsatisfiable. Without this, all three
 * failure modes surface as the same generic "increase maxSessionTurns" line
 * even though the fix is a permissions / schema change, not a turns bump.
 *
 * 日本語
 * セッションのターン上限を超えた場合を統一的に処理する。
 * `--json-schema` を指定した場合は、構造化出力の実行が終わらない典型的な原因を示す。
 * モデルが `structured_output` を呼んでいない、ツールが `permissions.deny` や `--exclude-tools`
 * で拒否された、スキーマに適合する値を作れない、など。ヒントがなければ 3 つの失敗が
 * いずれも maxSessionTurns の引き上げを促す共通のメッセージになる。
 * 権限やスキーマの修正が必要でも、ターン数の問題に見えてしまう。
 */
export async function handleMaxTurnsExceededError(
  config: Config,
): Promise<never> {
  const baseMessage =
    'Reached max session turns for this session. Increase the number of turns by specifying maxSessionTurns in settings.json.';
  const jsonSchemaActive = config.getJsonSchema?.() !== undefined;
  const message = jsonSchemaActive
    ? `${baseMessage}\nNote: --json-schema is active. If the model never called structured_output, verify it isn't denied by permissions.deny / --exclude-tools and that the schema is satisfiable.`
    : baseMessage;
  const maxTurnsError = new FatalTurnLimitedError(message);

  if (config.getOutputFormat() === OutputFormat.JSON) {
    const formatter = new JsonFormatter();
    const formattedError = formatter.formatError(
      maxTurnsError,
      maxTurnsError.exitCode,
    );

    writeStderrLine(formattedError);
  } else {
    writeStderrLine(maxTurnsError.message);
  }
  return exitAfterCleanup(maxTurnsError.exitCode);
}

/**
 * Emits the structured "run aborted by budget" error and exits. Used by
 * the non-interactive run loop when `--max-wall-time` or `--max-tool-calls`
 * fires (see `RunBudgetEnforcer`). Exit code is 55, distinct from the
 * turn-cap exit code 53 and SIGINT's 130 so CI scripts can branch on the
 * reason.
 *
 * The output shape intentionally mirrors `handleMaxTurnsExceededError` /
 * `handleCancellationError`: structured JSON only on `OutputFormat.JSON`
 * and plain stderr for everything else (incl. STREAM_JSON). Emitting a
 * structured envelope on STREAM_JSON too is a real gap, but it's a
 * codebase-wide convention question that affects cancel / max-turns
 * equally, not a budget-specific decision.
 *
 * 日本語
 * 上限に達して実行を中断したことを表す構造化エラーを送り、終了する。非対話の実行ループで
 * `--max-wall-time` または `--max-tool-calls` の制限に達した場合に使う（`RunBudgetEnforcer` を参照）。
 * 終了コードは 55。ターン上限の 53 や SIGINT の 130 と区別し、CI スクリプトが理由に応じて分岐できる。
 * 出力形式は `handleMaxTurnsExceededError` と `handleCancellationError` に合わせている。
 * `OutputFormat.JSON` だけ構造化 JSON を送り、STREAM_JSON を含む残りの形式では標準エラーに出す。
 * STREAM_JSON で構造化エラーを出せない点は課題だが、キャンセルとターン上限にも
 * 当てはまるリポジトリ全体の出力規約であり、この上限だけで決まるものではない。
 */
export async function handleBudgetExceededError(
  config: Config,
  exceeded: BudgetExceeded,
  onExitCommitted?: () => void,
): Promise<never> {
  const fatal = new FatalBudgetExceededError(exceeded.message);
  if (config.getOutputFormat() === OutputFormat.JSON) {
    const formatter = new JsonFormatter();
    writeStderrLine(formatter.formatError(fatal, fatal.exitCode));
  } else {
    writeStderrLine(fatal.message);
  }
  return exitAfterCleanup(fatal.exitCode, onExitCommitted);
}
