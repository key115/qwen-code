/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: query() が終わったときの終了情報（Terminal）を、計測・テレメトリ用の
// 「終了理由の詳細」（TaskTerminalReasonDetail）とエラー種別に分類する。
// 「なぜタスクが終わったのか」（正常完了・中断・ターン上限・フック停止・API エラー等）を
// 一意のラベルにそろえ、ホスト側の統計や表示に渡すため。
// classifyTaskTerminal() は core/agent-loop.ts から再エクスポートされ、ホスト側で使われる。
// PostCompactContextLimitError は event-bus/llm/request-preparation.ts で投げられる。
import { isPromptTooLongError } from '../compression-v2/ptl-retry.js';
import { REPEATED_TOOL_CALL_TERMINAL_REASON } from '../tool-executor/index.js';
import {
  MalformedToolUseError,
  MalformedToolUseExhaustedError,
} from './malformed-tool-use.js';
import type { Terminal } from './query-event.js';
import { classifyStopFailureError, InvalidStreamError } from './stream-errors.js';

// 【補足】終了理由の詳細ラベル（文字列リテラルのユニオン型＝Java の enum に近い）。
export type TaskTerminalReasonDetail =
  | 'aborted_streaming'
  | 'aborted_tools'
  | 'repeated_tool_call_denied'
  | 'max_turns'
  | 'hook_stopped'
  | 'model_refusal'
  | 'prompt_too_long'
  | 'post_compact_context_limit'
  | 'malformed_tool_use_exhausted'
  | 'model_error'
  | 'turn_setup_failed'
  | 'api_error'
  | 'unclassified_error'
  | 'unclassified_abort'
  | 'unclassified_terminal'
  | 'completed';

// 【補足】分類結果。errorKind は classifyStopFailureError()（stream-errors.ts）の戻り値型をそのまま使う
// （`ReturnType<typeof f>` は「関数 f の戻り値の型」を取り出す TypeScript の型演算）。
export interface TaskTerminalClassification {
  terminalReasonDetail?: TaskTerminalReasonDetail;
  errorKind?: ReturnType<typeof classifyStopFailureError>;
}

/**
 * Legacy name and code retained for compatibility. This guard now
 * runs only when automatic context recovery is unavailable.
 *
 * 日本語
 * 互換性のために旧来の名前とコードを残している。現在このガードは、自動コンテキスト回復
 * （自動圧縮など）が使えないときにだけ動く。
 * 【補足】コンテキストがモデル上限を超え、自動回復もできない場合に投げられ、ユーザーに
 * /compact か /clear を促すメッセージを出す。
 */
export class PostCompactContextLimitError extends Error {
  readonly code = 'POST_COMPACT_CONTEXT_LIMIT';

  constructor() {
    super(
      'Context exceeds the limit and automatic context recovery is unavailable. Run /compact or /clear, then retry.',
    );
    this.name = 'PostCompactContextLimitError';
  }
}

// 【補足】Terminal を終了理由ラベルに分類する。判定は上から順に優先され、最初に一致したものを返す:
//   1. 種類つきの中断（abortKind）→ そのまま 2. 繰り返しツール呼び出しの拒否 3. ターン上限
//   4. フックによる停止 5. 圧縮後もコンテキスト超過 6. モデルの拒否応答（refusal）
//   7. プロンプト長超過 8. 壊れた tool_use の再試行切れ 9. 不正ストリーム等のモデル側エラー
//   10. その他のエラー: requestIndex === 0（最初の要求すら成功していない）ならターン準備失敗、
//       それ以外は errorKind が分かれば api_error、分からなければ unclassified_error
//   11. 正常終了（end_turn）→ completed、種類不明の中断 → unclassified_abort
// 【推測】requestIndex はそれまでに開始したモデル要求の番号（0 なら 1 件目の要求も始まっていない／成功していない）。
export function classifyTaskTerminal(
  terminal: Terminal,
  requestIndex: number,
): TaskTerminalClassification {
  if (terminal.reason === 'abort' && terminal.abortKind) {
    return { terminalReasonDetail: terminal.abortKind };
  }
  if (terminal.reason === REPEATED_TOOL_CALL_TERMINAL_REASON) {
    return { terminalReasonDetail: 'repeated_tool_call_denied' };
  }
  if (terminal.reason === 'max_turns') {
    return { terminalReasonDetail: 'max_turns' };
  }
  if (terminal.terminalDetail === 'hook_stopped') {
    return { terminalReasonDetail: 'hook_stopped' };
  }
  if (terminal.error instanceof PostCompactContextLimitError) {
    return {
      terminalReasonDetail: 'post_compact_context_limit',
      errorKind: 'invalid_request',
    };
  }
  if (terminal.modelStopReason === 'refusal') {
    return { terminalReasonDetail: 'model_refusal' };
  }
  if (isPromptTooLongError(terminal.error)) {
    return { terminalReasonDetail: 'prompt_too_long' };
  }
  if (terminal.error instanceof MalformedToolUseExhaustedError) {
    return { terminalReasonDetail: 'malformed_tool_use_exhausted' };
  }
  if (
    terminal.error instanceof InvalidStreamError ||
    terminal.error instanceof MalformedToolUseError
  ) {
    return { terminalReasonDetail: 'model_error' };
  }
  if (terminal.reason === 'error') {
    const errorKind = classifyStopFailureError(terminal.error);
    if (requestIndex === 0) {
      return {
        terminalReasonDetail: 'turn_setup_failed',
        ...(errorKind !== 'unknown' ? { errorKind } : {}),
      };
    }
    if (errorKind !== 'unknown') {
      return {
        terminalReasonDetail: 'api_error',
        errorKind,
      };
    }
    return { terminalReasonDetail: 'unclassified_error' };
  }
  if (terminal.reason === 'end_turn') {
    return { terminalReasonDetail: 'completed' };
  }
  if (terminal.reason === 'abort') {
    return { terminalReasonDetail: 'unclassified_abort' };
  }
  // Concrete fallback: an absent field would stay indistinguishable from clients that report no detail. （具体的なフォールバック値: フィールドを省略すると「詳細を報告しないクライアント」と区別できなくなるため、必ず値を入れる）
  return { terminalReasonDetail: 'unclassified_terminal' };
}
