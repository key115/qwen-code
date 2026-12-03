/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Attributes, Span, SpanContext } from '@opentelemetry/api';
import type { Config } from '../config/config.js';
import {
  addAgentInputMessageAttributes,
  addAgentOutputMessageAttributes,
  addModelOutputAttributes,
  addSystemPromptAttributes,
  addToolArgumentsAttributes,
  addToolCallResultAttributes,
  addToolInputAttributes,
  addToolResultAttributes,
  addToolSchemaAttributes,
  addUserPromptAttributes,
  AgentOutputMessageCapture,
  clearDetailedSpanState,
  truncateContent,
} from './detailed-span-attributes.js';
import { DEFAULT_SENSITIVE_SPAN_ATTRIBUTE_MAX_LENGTH } from './constants.js';

// 【補足】このファイルの役割: detailed-span-attributes.ts の単体テスト。このモジュールは、ユーザーの
// プロンプト・システムプロンプト・ツール定義・ツール引数/結果・モデルの最終応答といった「機密になりうる中身」を、
// OpenTelemetry の GenAI セマンティック規約のキー（gen_ai.input.messages, gen_ai.output.messages,
// gen_ai.tool.call.arguments など）でスパン属性に書き込む。
// - 書き込むのは「機密スパン属性を含める」設定が有効、かつ SDK が初期化済みのときだけ。
// - 上限長を超える JSON は途中で切らず丸ごと省略する（壊れた JSON を出さない）。
// - 書き込み失敗や循環参照があっても呼び出し側（packages/core/src/core/client.ts など）に例外を伝えない。

// 【補足】vi.hoisted() で作った値は vi.mock のファクトリより先に初期化されるので、モック内から参照できる。
// テストごとに書き換えて「機密属性の有効/無効」「SDK 初期化の有無」「上限長」を切り替えるための共有状態。
const mockState = vi.hoisted(() => ({
  sdkInitialized: true,
  sensitiveEnabled: true,
  maxLength: 1024 * 1024,
}));

vi.mock('./sdk.js', () => ({
  isTelemetrySdkInitialized: () => mockState.sdkInitialized,
}));

// 【補足】書き込まれた属性を attrs で後から確認できるようにした Span のテスト用実装。
// span() はメソッドの大半を「何もせず this を返す」形で実装し、setAttribute(s) だけ attrs に記録する。
interface MockSpan extends Span {
  attrs: Record<string, unknown>;
}

// 【補足】機密属性の有効/無効と上限長だけを返す最小限の Config モック。
function config(): Config {
  return {
    getTelemetryIncludeSensitiveSpanAttributes: () =>
      mockState.sensitiveEnabled,
    getTelemetrySensitiveSpanAttributeMaxLength: () => mockState.maxLength,
  } as unknown as Config;
}

function span(): MockSpan {
  const attrs: Record<string, unknown> = {};
  return {
    attrs,
    setAttributes(values: Attributes) {
      Object.assign(attrs, values);
      return this;
    },
    setAttribute(key: string, value: unknown) {
      attrs[key] = value;
      return this;
    },
    addEvent() {
      return this;
    },
    spanContext(): SpanContext {
      return {
        traceId: '0'.repeat(32),
        spanId: '0'.repeat(16),
        traceFlags: 0,
      };
    },
    setStatus() {
      return this;
    },
    end() {},
    updateName() {
      return this;
    },
    isRecording() {
      return true;
    },
    recordException() {
      return this;
    },
    addLink() {
      return this;
    },
    addLinks() {
      return this;
    },
  };
}

describe('detailed span attributes', () => {
  beforeEach(() => {
    mockState.sdkInitialized = true;
    mockState.sensitiveEnabled = true;
    mockState.maxLength = DEFAULT_SENSITIVE_SPAN_ATTRIBUTE_MAX_LENGTH;
  });

  // 【補足】文字列を上限長に切り詰める関数。切り詰めたかどうか（truncated）も返す。
  // 第 3 引数は「事前に切り詰め済みの文字列」の元の長さ。上限 0・負数・NaN・無限大は TypeError。
  describe('truncateContent', () => {
    it('preserves content at or below the limit', () => {
      expect(truncateContent('hello', 5)).toEqual({
        content: 'hello',
        truncated: false,
      });
    });

    it('uses the default 1 MiB limit', () => {
      const content = 'x'.repeat(
        DEFAULT_SENSITIVE_SPAN_ATTRIBUTE_MAX_LENGTH + 1,
      );
      const result = truncateContent(content);
      expect(result.content).toHaveLength(
        DEFAULT_SENSITIVE_SPAN_ATTRIBUTE_MAX_LENGTH,
      );
      expect(result.truncated).toBe(true);
    });

    it('bounds oversized content and marks it truncated', () => {
      const result = truncateContent('x'.repeat(100), 50);
      expect(result.content).toHaveLength(50);
      expect(result.truncated).toBe(true);
    });

    it('keeps a visible marker within very small limits', () => {
      expect(truncateContent('long', 3)).toEqual({
        content: '...',
        truncated: true,
      });
    });

    it('accepts a prebounded prefix with a larger original length', () => {
      expect(truncateContent('abc', 3, 6)).toEqual({
        content: 'abc',
        truncated: true,
      });
    });

    it('rejects an original length shorter than the content', () => {
      expect(() => truncateContent('abcd', 4, 3)).toThrow(TypeError);
    });

    it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])(
      'rejects invalid maximum %s',
      (maxLength) => {
        expect(() => truncateContent('x', maxLength)).toThrow(TypeError);
      },
    );
  });

  // 【補足】ここからはスパンへの書き込み関数のテスト。
  // 対話（interaction）スパンの new_context 属性は、従来どおり '[USER PROMPT]\n' を前置した形式であることを確認する。
  it('keeps interaction new_context behavior unchanged', () => {
    const target = span();
    addUserPromptAttributes(config(), target, 'hello');
    expect(target.attrs['new_context']).toBe('[USER PROMPT]\nhello');
  });

  // 【補足】エージェント呼び出しの入力は、@file 展開前の生のプロンプトを user メッセージ 1 件として書く。
  it('writes one raw user message for an agent invocation', () => {
    const target = span();
    addAgentInputMessageAttributes(config(), target, 'raw @file prompt');
    expect(JSON.parse(target.attrs['gen_ai.input.messages'] as string)).toEqual(
      [
        {
          role: 'user',
          parts: [{ type: 'text', content: 'raw @file prompt' }],
        },
      ],
    );
  });

  // 【補足】最終応答は assistant メッセージ 1 件。終了理由（finish reason）はプロバイダー固有の
  // 'STOP' から GenAI 規約の 'stop' へ正規化する。
  it('writes one normalized final agent output message', () => {
    const target = span();
    addAgentOutputMessageAttributes(config(), target, '{"ok":true}', 'STOP');
    expect(
      JSON.parse(target.attrs['gen_ai.output.messages'] as string),
    ).toEqual([
      {
        role: 'assistant',
        parts: [{ type: 'text', content: '{"ok":true}' }],
        finish_reason: 'stop',
      },
    ]);
  });

  // 【補足】プロバイダー固有の終了理由と規約上の値の対応表。安全フィルター系はすべて 'content_filter' にまとめる。
  it.each([
    ['MAX_TOKENS', 'length'],
    ['SAFETY', 'content_filter'],
    ['RECITATION', 'content_filter'],
    ['LANGUAGE', 'content_filter'],
    ['BLOCKLIST', 'content_filter'],
    ['PROHIBITED_CONTENT', 'content_filter'],
    ['SPII', 'content_filter'],
    ['IMAGE_SAFETY', 'content_filter'],
    ['IMAGE_PROHIBITED_CONTENT', 'content_filter'],
    ['IMAGE_RECITATION', 'content_filter'],
    ['IMAGE_OTHER', 'content_filter'],
    ['tool_calls', 'tool_call'],
    ['function_call', 'tool_call'],
    ['MALFORMED_FUNCTION_CALL', 'malformed_function_call'],
  ])('normalizes agent finish reason %s to %s', (input, expected) => {
    const target = span();
    addAgentOutputMessageAttributes(config(), target, 'answer', input);
    expect(
      JSON.parse(target.attrs['gen_ai.output.messages'] as string),
    ).toMatchObject([{ finish_reason: expected }]);
  });

  // 【補足】空白だけの入力・終了理由なし・終了理由が未指定（UNSPECIFIED）・空白だけの出力は「不完全」として書かない。
  it('omits empty or incomplete agent messages', () => {
    const target = span();
    addAgentInputMessageAttributes(config(), target, ' \n\t ');
    addAgentOutputMessageAttributes(config(), target, 'answer', '');
    addAgentOutputMessageAttributes(
      config(),
      target,
      'answer',
      'FINISH_REASON_UNSPECIFIED',
    );
    addAgentOutputMessageAttributes(config(), target, ' \n\t ', 'STOP');
    expect(target.attrs).toEqual({});
  });

  // 【補足】上限 20 文字では JSON 全体が収まらないので、切り詰めずに属性ごと省略する。
  it('omits complete agent message JSON when it exceeds the limit', () => {
    mockState.maxLength = 20;
    const target = span();
    addAgentInputMessageAttributes(config(), target, 'raw prompt');
    addAgentOutputMessageAttributes(config(), target, 'answer', 'stop');
    expect(target.attrs).toEqual({});
  });

  // 【補足】AgentOutputMessageCapture はストリーミング応答のテキスト片を溜めて最終応答を組み立てるクラス
  // （client.ts から使われる）。手順: beginResponse() → appendText() を繰り返す → observeFinishReason()
  // → commitResponse(ツール呼び出しの有無) → writeToSpan()。ツール呼び出しが無い完了応答だけを記録する。
  it('captures only a completed response without pending tools', () => {
    const target = span();
    const capture = new AgentOutputMessageCapture(config());
    capture.beginResponse();
    capture.appendText('final ');
    capture.appendText('answer');
    capture.observeFinishReason('STOP');
    capture.commitResponse(false);
    capture.writeToSpan(target);
    expect(
      JSON.parse(target.attrs['gen_ai.output.messages'] as string),
    ).toEqual([
      {
        role: 'assistant',
        parts: [{ type: 'text', content: 'final answer' }],
        finish_reason: 'stop',
      },
    ]);
  });

  // 【補足】リトライ時の扱い: restartAttempt(false) は失敗した試行のテキストを捨て、
  // restartAttempt(true) は途中までのテキストを残して続き（continuation）を連結する。
  it('resets failed attempts and preserves continuation fragments', () => {
    const target = span();
    const capture = new AgentOutputMessageCapture(config());
    capture.beginResponse();
    capture.appendText('discarded');
    capture.restartAttempt(false);
    capture.appendText('kept ');
    capture.restartAttempt(true);
    capture.appendText('continuation');
    capture.observeFinishReason('MAX_TOKENS');
    capture.commitResponse(false);
    capture.writeToSpan(target);
    expect(
      JSON.parse(target.attrs['gen_ai.output.messages'] as string),
    ).toMatchObject([
      {
        parts: [{ content: 'kept continuation' }],
        finish_reason: 'length',
      },
    ]);
  });

  // 【補足】一度コミットした古い応答があっても、次の応答がツール呼び出しを含めば記録は無効になる
  // （ツール呼び出し付きの応答は「最終応答」ではないので、古い応答を最終応答として出してはいけない）。
  it('invalidates stale, tool, and incomplete captures', () => {
    const target = span();
    const capture = new AgentOutputMessageCapture(config());
    capture.beginResponse();
    capture.appendText('old');
    capture.observeFinishReason('STOP');
    capture.commitResponse(false);
    capture.beginResponse();
    capture.appendText('new');
    capture.observeFinishReason('STOP');
    capture.commitResponse(true);
    capture.writeToSpan(target);
    expect(target.attrs).toEqual({});
  });

  // 【補足】上限を超えたテキストはメモリに溜め続けず、記録自体を諦める（巨大な応答でのメモリ消費を防ぐ）。
  it('bounds oversized output capture in memory', () => {
    mockState.maxLength = 10;
    const target = span();
    const capture = new AgentOutputMessageCapture(config());
    capture.beginResponse();
    capture.appendText('01234567890');
    capture.observeFinishReason('STOP');
    capture.commitResponse(false);
    capture.writeToSpan(target);
    expect(target.attrs).toEqual({});
  });

  // 【補足】機密属性が無効、または SDK 未初期化なら何も書かない（プライバシー保護の最重要条件）。
  it('omits agent messages when sensitive telemetry is disabled or inactive', () => {
    const target = span();
    mockState.sensitiveEnabled = false;
    addAgentInputMessageAttributes(config(), target, 'disabled input');
    addAgentOutputMessageAttributes(
      config(),
      target,
      'disabled output',
      'STOP',
    );
    mockState.sensitiveEnabled = true;
    mockState.sdkInitialized = false;
    addAgentInputMessageAttributes(config(), target, 'inactive input');
    addAgentOutputMessageAttributes(
      config(),
      target,
      'inactive output',
      'STOP',
    );
    expect(target.attrs).toEqual({});
  });

  // 【補足】setAttribute が例外を投げても呼び出し側へ伝播しない（テレメトリの失敗で本処理を止めない）。
  it('does not let agent-message Span API failures affect the caller', () => {
    const target = span();
    target.setAttribute = () => {
      throw new Error('cannot set');
    };
    expect(() =>
      addAgentInputMessageAttributes(config(), target, 'input'),
    ).not.toThrow();
    expect(() =>
      addAgentOutputMessageAttributes(config(), target, 'output', 'STOP'),
    ).not.toThrow();
  });

  // 【補足】対話スパンの new_context は JSON ではないので切り詰めて書き、切り詰めた事実と元の長さも属性に残す。
  it('keeps interaction truncation metadata', () => {
    mockState.maxLength = 20;
    const target = span();
    addUserPromptAttributes(config(), target, 'x'.repeat(100));
    expect(String(target.attrs['new_context'])).toHaveLength(20);
    expect(target.attrs['new_context_truncated']).toBe(true);
    expect(target.attrs['new_context_original_length']).toBe(100);
  });

  it('omits interaction content when disabled, uninitialized, or empty', () => {
    const target = span();
    mockState.sensitiveEnabled = false;
    addUserPromptAttributes(config(), target, 'disabled');
    mockState.sensitiveEnabled = true;
    mockState.sdkInitialized = false;
    addUserPromptAttributes(config(), target, 'uninitialized');
    mockState.sdkInitialized = true;
    addUserPromptAttributes(config(), target, '');
    expect(target.attrs).toEqual({});
  });

  // 【補足】旧来の互換用ヘルパー（addSystemPromptAttributes など）も、今は標準 GenAI キーにだけ書き込み、
  // 旧キー（system_prompt, tools, tool_input など）は使わないことを確認する。
  it('writes compatibility helpers only to standard GenAI keys', () => {
    const target = span();
    addSystemPromptAttributes(config(), target, 'system');
    addToolSchemaAttributes(config(), target, [
      { type: 'function', name: 'read' },
    ]);
    addModelOutputAttributes(config(), target, 'answer', 'stop');
    addToolInputAttributes(config(), target, 'read', '{"path":"a"}');
    addToolResultAttributes(config(), target, 'read', '{"output":"ok"}');

    expect(
      JSON.parse(target.attrs['gen_ai.system_instructions'] as string),
    ).toEqual([{ type: 'text', content: 'system' }]);
    expect(
      JSON.parse(target.attrs['gen_ai.tool.definitions'] as string),
    ).toEqual([{ type: 'function', name: 'read' }]);
    expect(
      JSON.parse(target.attrs['gen_ai.output.messages'] as string),
    ).toEqual([
      {
        role: 'assistant',
        parts: [{ type: 'text', content: 'answer' }],
        finish_reason: 'stop',
      },
    ]);
    expect(target.attrs['gen_ai.tool.call.arguments']).toBe('{"path":"a"}');
    expect(target.attrs['gen_ai.tool.call.result']).toBe('{"output":"ok"}');
    expect(Object.keys(target.attrs)).not.toEqual(
      expect.arrayContaining([
        'system_prompt',
        'tools',
        'response.model_output',
        'tool_input',
        'tool_result',
      ]),
    );
  });

  // 【補足】ストリーミングでは終了理由の後にも理由なしのチャンクが届くことがある。後から来た空の理由で上書きしない。
  it('retains an explicit finish reason across later incomplete chunks', () => {
    const target = span();
    const capture = new AgentOutputMessageCapture(config());
    capture.beginResponse();
    capture.appendText('answer');
    capture.observeFinishReason('STOP');
    capture.observeFinishReason(undefined);
    capture.observeFinishReason('FINISH_REASON_UNSPECIFIED');
    capture.commitResponse(false);
    capture.writeToSpan(target);
    expect(
      JSON.parse(target.attrs['gen_ai.output.messages'] as string),
    ).toMatchObject([{ finish_reason: 'stop' }]);
  });

  it('does not synthesize output without a finish reason', () => {
    const target = span();
    addModelOutputAttributes(config(), target, 'answer');
    expect(target.attrs['gen_ai.output.messages']).toBeUndefined();
  });

  // 【補足】ツール引数・結果は JSON オブジェクトであることが規約上の前提。配列や文字列は書かない。空オブジェクト {} は有効。
  it('requires object roots for tool arguments and results', () => {
    const target = span();
    addToolArgumentsAttributes(config(), target, []);
    addToolCallResultAttributes(config(), target, 'result');
    expect(target.attrs['gen_ai.tool.call.arguments']).toBeUndefined();
    expect(target.attrs['gen_ai.tool.call.result']).toBeUndefined();
  });

  it('preserves empty tool objects', () => {
    const target = span();
    addToolArgumentsAttributes(config(), target, {});
    addToolCallResultAttributes(config(), target, {});
    expect(target.attrs['gen_ai.tool.call.arguments']).toBe('{}');
    expect(target.attrs['gen_ai.tool.call.result']).toBe('{}');
  });

  it('omits complete JSON attributes that exceed the configured limit', () => {
    mockState.maxLength = 5;
    const target = span();
    addToolArgumentsAttributes(config(), target, { value: 'too long' });
    expect(target.attrs['gen_ai.tool.call.arguments']).toBeUndefined();
  });

  // 【補足】循環参照は JSON.stringify で例外になるが、それを捕まえて属性を省略し、呼び出し側には影響させない。
  it('omits cyclic values without affecting the caller', () => {
    const value: Record<string, unknown> = {};
    value['self'] = value;
    const target = span();
    expect(() =>
      addToolArgumentsAttributes(config(), target, value),
    ).not.toThrow();
    expect(target.attrs['gen_ai.tool.call.arguments']).toBeUndefined();
  });

  // 【補足】Proxy（オブジェクト操作を横取りできる JS の仕組み）で、キー列挙時に例外を投げる値を作り、
  // シリアライザーが失敗しても呼び出し側へ例外が漏れないことを確認する。
  it('does not let serializer or Span API failures affect the caller', () => {
    const uninspectable = new Proxy(
      {},
      {
        ownKeys() {
          throw new Error('cannot inspect');
        },
      },
    );
    const target = span();
    target.setAttribute = () => {
      throw new Error('cannot set');
    };

    expect(() =>
      addToolArgumentsAttributes(config(), target, uninspectable),
    ).not.toThrow();
    expect(() =>
      addToolCallResultAttributes(config(), target, { output: 'ok' }),
    ).not.toThrow();
  });

  it('honors the sensitive-data switch and SDK state', () => {
    const target = span();
    mockState.sensitiveEnabled = false;
    addToolArgumentsAttributes(config(), target, { secret: true });
    mockState.sensitiveEnabled = true;
    mockState.sdkInitialized = false;
    addToolCallResultAttributes(config(), target, { secret: true });
    expect(target.attrs).toEqual({});
  });

  // 【補足】以前は内部状態を持っていた名残の関数。外部から呼ばれても壊れないよう、何もしない関数として残している。
  it('keeps the old state reset export as a no-op', () => {
    expect(() => clearDetailedSpanState()).not.toThrow();
  });
});
