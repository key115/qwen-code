/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: query-terminal.ts の classifyTaskTerminal()（agent-loop.ts から再エクスポート）
// の単体テスト。エージェントの 1 タスク（query() の実行）が終わったときの終了情報 Terminal を、
// テレメトリ用の「終了理由の詳細ラベル」（terminalReasonDetail）とエラー種別（errorKind）に
// 正しく分類できるかを確認する。
// ラベルがずれると「なぜタスクが終わったか」の統計が誤るため、到達しうる終了パターンを網羅的に表で検証する。
// モックは使わず、本物のエラークラス（PostCompactContextLimitError 等）のインスタンスを渡している。
import { describe, expect, it } from 'vitest';
import { cloneUsage } from '../protocol/provider/empty-usage.js';
import type { Terminal } from './query-event.js';
import {
  classifyTaskTerminal,
  PostCompactContextLimitError,
} from './agent-loop.js';
import {
  MalformedToolUseError,
  MalformedToolUseExhaustedError,
} from './malformed-tool-use.js';
import { InvalidStreamError } from './stream-errors.js';

// 【補足】テスト用の Terminal を作るヘルパー。既定値は「1 ターンで正常終了（end_turn）」で、
// 各ケースで変えたいフィールドだけを overrides で上書きする。
// Partial<Terminal> は「Terminal の全フィールドを省略可能にした型」（Java にはない TypeScript の型演算）。
// `...overrides` はオブジェクトのスプレッド構文で、後に書いた値が既定値を上書きする。
function terminal(overrides: Partial<Terminal>): Terminal {
  return {
    reason: 'end_turn',
    numTurns: 1,
    usage: cloneUsage(),
    durationMs: 1,
    ...overrides,
  };
}

// 【補足】classifyTaskTerminal(terminal, requestIndex) は判定順に優先度があり、最初に一致した分類を返す。
// requestIndex は【推測】そのタスク内のモデル要求の番号で、0 は「最初の要求の準備段階で失敗した」ことを表す。
describe('Agent effect Task classification', () => {
  // 【補足】it.each は表駆動テスト（JUnit の @ParameterizedTest に相当）。各行は
  // [入力の Terminal, requestIndex, 期待される分類結果] の 3 要素。
  // 主な検証ポイント:
  //   - 中断（abort）は abortKind があればその種類、なければ unclassified_abort になる
  //   - PostCompactContextLimitError は requestIndex=0 でも turn_setup_failed にならず、
  //     専用ラベル + errorKind 'invalid_request' になる（判定がエラー一般より優先されるため）
  //   - InvalidStreamError / MalformedToolUseError はモデル側の不正応答として model_error
  //   - HTTP 429 は requestIndex=0 なので turn_setup_failed（errorKind は rate_limit）
  //   - HTTP 500 は requestIndex=1 なので api_error（errorKind は server_error）
  //   - 正常終了（end_turn）は completed
  it.each([
    [
      terminal({ reason: 'abort', abortKind: 'aborted_streaming' }),
      1,
      { terminalReasonDetail: 'aborted_streaming' },
    ],
    [
      terminal({ reason: 'abort', abortKind: 'aborted_tools' }),
      1,
      { terminalReasonDetail: 'aborted_tools' },
    ],
    [
      terminal({ reason: 'abort' }),
      1,
      { terminalReasonDetail: 'unclassified_abort' },
    ],
    [
      terminal({ reason: 'repeated_tool_call_denied' }),
      1,
      { terminalReasonDetail: 'repeated_tool_call_denied' },
    ],
    [terminal({ reason: 'max_turns' }), 1, { terminalReasonDetail: 'max_turns' }],
    [
      terminal({ terminalDetail: 'hook_stopped' }),
      1,
      { terminalReasonDetail: 'hook_stopped' },
    ],
    [
      terminal({ modelStopReason: 'refusal' }),
      1,
      { terminalReasonDetail: 'model_refusal' },
    ],
    [
      terminal({ reason: 'error', error: new Error('prompt is too long') }),
      1,
      { terminalReasonDetail: 'prompt_too_long' },
    ],
    [
      terminal({
        reason: 'error',
        error: new PostCompactContextLimitError(),
      }),
      0,
      {
        terminalReasonDetail: 'post_compact_context_limit',
        errorKind: 'invalid_request',
      },
    ],
    [
      terminal({
        reason: 'error',
        error: new MalformedToolUseExhaustedError(),
      }),
      1,
      { terminalReasonDetail: 'malformed_tool_use_exhausted' },
    ],
    [
      terminal({
        reason: 'error',
        error: new InvalidStreamError('bad stream', 'NO_FINISH_REASON'),
      }),
      1,
      { terminalReasonDetail: 'model_error' },
    ],
    [
      terminal({ reason: 'error', error: new MalformedToolUseError() }),
      1,
      { terminalReasonDetail: 'model_error' },
    ],
    [
      terminal({ reason: 'error', error: Object.assign(new Error('429'), { status: 429 }) }),
      0,
      { terminalReasonDetail: 'turn_setup_failed', errorKind: 'rate_limit' },
    ],
    [
      terminal({ reason: 'error', error: Object.assign(new Error('500'), { status: 500 }) }),
      1,
      { terminalReasonDetail: 'api_error', errorKind: 'server_error' },
    ],
    [terminal({ reason: 'end_turn' }), 1, { terminalReasonDetail: 'completed' }],
    // 【補足】`as const` は配列を読み取り専用のタプル型として推論させる指定。
    // これにより各行の要素の型が it.each のコールバック引数に正しく伝わる。
  ] as const)(
    'maps a reachable terminal to one detail',
    (input, requestIndex, expected) => {
      expect(classifyTaskTerminal(input, requestIndex)).toEqual(expected);
    },
  );

  // 【補足】status を持たない一般的な Error（種類を判別できないエラー）でも、ラベルを省略せず
  // 明示的に 'unclassified_error' を返すことを確認する。ラベルが無いと「詳細を報告しない
  // クライアント」と区別できなくなるため。
  it('reports an explicit detail for an unclassified runtime error', () => {
    expect(
      classifyTaskTerminal(
        terminal({ reason: 'error', error: new Error('opaque') }),
        1,
      ),
    ).toEqual({ terminalReasonDetail: 'unclassified_error' });
  });

});
