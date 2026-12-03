/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  context,
  ROOT_CONTEXT,
  type Attributes,
  type Context,
  type Span,
  type SpanContext,
} from '@opentelemetry/api';
import { describe, expect, it } from 'vitest';
import {
  createGenAiExchange,
  reportAnthropicFollowingRequest,
  reportAnthropicRequest,
  reportAnthropicResponse,
  reportOpenAiChunk,
  reportOpenAiRequest,
  reportOpenAiResponse,
} from './gen-ai-request.js';

// 【補足】このファイルの役割: gen-ai-request.ts の「exchange（やり取り）」機構の振る舞いテスト。
// exchange とは、1 回の LLM 呼び出し（llm_request スパン）に対してリクエストとレスポンスの中身を
// OTel GenAI 属性として記録する仕組み。流れは次のとおり:
//   1. createGenAiExchange() でスパンに紐づくコントローラーを作り、OTel Context に登録する
//      （本番では loggingContentGenerator.ts が呼ぶ）。
//   2. プロバイダー実装が送信直前のリクエストで reportXxxRequest(リクエスト, context) を呼び、
//      試行ハンドル（attempt handle）を受け取る。
//   3. 応答やチャンクを reportXxxResponse/Chunk(ハンドル, ...) で渡す。
//   4. controller.finalize(成功したか) で出力属性を書き込み、終了理由の一覧を返す。
// ここでは「最初のリクエストだけ記録」「最新の試行の出力だけ記録」「並行実行の分離」
// 「テレメトリの失敗が呼び出し側に影響しない」といった規則を検証する。

// 【補足】書き込まれた属性を attributes で確認できる Span のテスト用実装。
interface MockSpan extends Span {
  attributes: Record<string, unknown>;
}

// 【補足】`this` を返すだけのメソッド実装（メソッドチェーン用）。TypeScript では第 1 引数に `this: T` と書くと
// this の型を宣言できる（実際の引数ではない）。
function self<T>(this: T): T {
  return this;
}

// 【補足】recording=false にすると isRecording() が false の「記録しないスパン」（サンプリング対象外など）を作れる。
function span(recording = true): MockSpan {
  const attributes: Record<string, unknown> = {};
  return {
    attributes,
    setAttributes(values: Attributes) {
      Object.assign(attributes, values);
      return this;
    },
    setAttribute(key: string, value: unknown) {
      attributes[key] = value;
      return this;
    },
    isRecording: () => recording,
    spanContext(): SpanContext {
      return {
        traceId: '0'.repeat(32),
        spanId: '0'.repeat(16),
        traceFlags: 0,
      };
    },
    setStatus: self,
    end() {},
    updateName: self,
    recordException: self,
    addEvent: self,
    addLink: self,
    addLinks: self,
  };
}

// 【補足】テスト用に exchange を作る。captureContent=false で本文（プロンプト/応答）を記録しない設定にできる。
function exchange(
  target: Span,
  captureContent = true,
  parent: Context = ROOT_CONTEXT,
) {
  return createGenAiExchange(parent, target, {
    captureContent,
    sensitiveAttributeMaxLength: 10_000,
  });
}

// A recording span plus an exchange observing it.
// 記録中のスパンと、それを観測する exchange の組。
function observe(captureContent = true) {
  const target = span();
  return { target, observed: exchange(target, captureContent) };
}

// A request whose only message is one user turn.
// ユーザーの発話 1 つだけをメッセージに持つリクエスト。
function userTurn(content: string) {
  return { messages: [{ role: 'user', content }] };
}

const inputOf = (s: MockSpan) => s.attributes['gen_ai.input.messages'];
const outputOf = (s: MockSpan) => s.attributes['gen_ai.output.messages'];

// An OpenAI stream chunk with one choice-0 delta; `finish_reason` only if given.
// choice 0 の差分（delta）を 1 つ持つ OpenAI のストリームチャンク。`finish_reason` は指定時のみ付ける。
function chunk(content: string, finish_reason?: string) {
  const choice = { index: 0, delta: { content } };
  return {
    choices: [
      finish_reason === undefined ? choice : { ...choice, finish_reason },
    ],
  };
}

describe('GenAI exchange observer', () => {
  // 【補足】基本形: リクエストのパラメーター（temperature）・入力メッセージ・ツール定義、応答の出力メッセージが
  // スパン属性に記録され、finalize() が終了理由の配列を返すこと。
  it('records provider-final request content and response content', () => {
    const { target, observed } = observe();
    const attempt = reportOpenAiRequest(
      {
        temperature: 0.2,
        messages: [{ role: 'user', content: 'hello' }],
        tools: [],
      },
      observed.context,
    );
    reportOpenAiResponse(attempt, {
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: 'answer' },
          finish_reason: 'stop',
        },
      ],
    });

    expect(observed.controller.finalize(true)).toEqual(['stop']);
    expect(target.attributes['gen_ai.request.temperature']).toBe(0.2);
    expect(JSON.parse(inputOf(target) as string)).toEqual([
      {
        role: 'user',
        parts: [{ type: 'text', content: 'hello' }],
      },
    ]);
    expect(target.attributes['gen_ai.tool.definitions']).toBe('[]');
    expect(JSON.parse(outputOf(target) as string)).toEqual([
      {
        role: 'assistant',
        parts: [{ type: 'text', content: 'answer' }],
        finish_reason: 'stop',
      },
    ]);
  });

  // 【補足】リトライで複数回リクエストした場合: 入力は最初のリクエストのものだけを記録し、
  // 出力は最新の試行（second）のものだけを記録する。古い試行（first）のハンドルに遅れて届いたチャンク（'late'）は無視される。
  it('keeps the first request snapshot and latest response attempt', () => {
    const { target, observed } = observe();
    const first = reportOpenAiRequest(userTurn('first'), observed.context);
    reportOpenAiChunk(first, chunk('old'));
    const second = reportOpenAiRequest(userTurn('second'), observed.context);
    reportOpenAiChunk(first, chunk('late', 'stop'));
    reportOpenAiChunk(second, chunk('new', 'length'));
    observed.controller.finalize(true);

    expect(inputOf(target)).toContain('first');
    expect(inputOf(target)).not.toContain('second');
    expect(outputOf(target)).toContain('new');
    expect(outputOf(target)).not.toContain('old');
    expect(outputOf(target)).not.toContain('late');
  });

  // 【補足】Anthropic でストリーミングに失敗して非ストリーミングで再試行（fallback）する場合、Context ではなく
  // 前の試行のハンドルから次の試行を始める。入力は最初のもの、出力は fallback の応答になる。
  it('starts a fallback attempt from its handle after context exit', () => {
    const { target, observed } = observe();
    const streamingAttempt = reportAnthropicRequest(
      { ...userTurn('initial'), stream: true },
      observed.context,
    );
    const fallbackAttempt = reportAnthropicFollowingRequest(
      userTurn('fallback'),
      streamingAttempt,
    );
    reportAnthropicResponse(fallbackAttempt, {
      content: [{ type: 'text', text: 'fallback answer' }],
      stop_reason: 'end_turn',
    });

    expect(observed.controller.finalize(true)).toEqual(['end_turn']);
    expect(inputOf(target)).toContain('initial');
    expect(inputOf(target)).not.toContain('fallback');
    expect(outputOf(target)).toContain('fallback answer');
  });

  // 【補足】ハンドルが無い（undefined）場合に、アクティブな Context から推測して別の exchange に書き込んではいけない。
  it('does not recover a missing fallback handle from the active context', () => {
    const target = span();
    const outer = exchange(target);

    context.with(outer.context, () => {
      expect(
        reportAnthropicFollowingRequest(userTurn('fallback'), undefined),
      ).toBeUndefined();
    });

    expect(target.attributes).toEqual({});
  });

  // 【補足】最初のリクエストが空でも「最初の 1 回」は消費済みになり、後のリクエストで入力属性を書き直さない。
  it('consumes an empty first snapshot', () => {
    const { target, observed } = observe();
    reportOpenAiRequest({}, observed.context);
    reportOpenAiRequest(
      {
        temperature: 0.9,
        messages: [{ role: 'user', content: 'later' }],
      },
      observed.context,
    );
    expect(target.attributes).toEqual({});
  });

  // 【補足】入れ子のスパンが記録対象外でも、外側の exchange に誤って書き込まないこと（内側が外側を覆い隠す）。
  it('shadows an outer observer for a non-recording nested span', () => {
    const outerSpan = span();
    const outer = exchange(outerSpan);
    const inner = exchange(span(false), true, outer.context);

    const innerAttempt = reportOpenAiRequest(
      { temperature: 0.9 },
      inner.context,
    );
    expect(innerAttempt).toBeUndefined();
    expect(outerSpan.attributes).toEqual({});

    reportOpenAiRequest({ temperature: 0.1 }, outer.context);
    expect(outerSpan.attributes['gen_ai.request.temperature']).toBe(0.1);
  });

  // 【補足】Context への登録（setValue）が失敗した場合も、外側の exchange に誤って書き込まないこと。
  // 親 Context の getValue は外側の値を返すので、素朴に探すと外側が見つかってしまう状況を作っている。
  it('does not fall back to an outer observer when context installation fails', () => {
    const outerSpan = span();
    const outer = exchange(outerSpan);
    const brokenParent: Context = {
      getValue: (key) => outer.context.getValue(key),
      setValue: () => {
        throw new Error('context write failed');
      },
      deleteValue: () => {
        throw new Error('context write failed');
      },
    };
    const inner = exchange(span(), true, brokenParent);

    expect(
      reportOpenAiRequest({ temperature: 0.9 }, inner.context),
    ).toBeUndefined();
    expect(outerSpan.attributes).toEqual({});
  });

  // 【補足】並行して進む 2 つの LLM 呼び出し（例: サブエージェント）の入出力が混ざらないこと。
  it('isolates concurrent exchange contexts and attempt handles', () => {
    const leftSpan = span();
    const rightSpan = span();
    const left = exchange(leftSpan);
    const right = exchange(rightSpan);
    const leftAttempt = reportOpenAiRequest(
      userTurn('left-input'),
      left.context,
    );
    const rightAttempt = reportOpenAiRequest(
      userTurn('right-input'),
      right.context,
    );
    reportOpenAiChunk(rightAttempt, chunk('right-output', 'stop'));
    reportOpenAiChunk(leftAttempt, chunk('left-output', 'stop'));
    left.controller.finalize(true);
    right.controller.finalize(true);

    expect(inputOf(leftSpan)).toContain('left-input');
    expect(outputOf(leftSpan)).toContain('left-output');
    expect(outputOf(leftSpan)).not.toContain('right-output');
    expect(inputOf(rightSpan)).toContain('right-input');
    expect(outputOf(rightSpan)).toContain('right-output');
  });

  // 【補足】ストリームの消費は context.with() の外で非同期に続くので、ハンドルさえあれば Context の外でも記録できること。
  it('uses an explicit handle after the creating context has exited', () => {
    const { target, observed } = observe();
    const attempt = reportOpenAiRequest({ messages: [] }, observed.context);
    reportOpenAiChunk(attempt, chunk('outside', 'stop'));
    observed.controller.finalize(true);
    expect(outputOf(target)).toContain('outside');
  });

  // 【補足】finalize() 後はハンドルが無効になり、後から届いたチャンクは無視される。2 回目の finalize() は何もしない（冪等）。
  it('invalidates handles and makes finalize idempotent', () => {
    const { target, observed } = observe();
    const attempt = reportOpenAiRequest({ messages: [] }, observed.context);
    reportOpenAiChunk(attempt, chunk('before', 'stop'));
    expect(observed.controller.finalize(true)).toEqual(['stop']);
    reportOpenAiChunk(attempt, chunk('after', 'length'));
    expect(observed.controller.finalize(false)).toBeUndefined();
    expect(outputOf(target)).not.toContain('after');
  });

  // 【補足】スパンへの書き込みが例外を投げても、LLM 呼び出し側に例外を伝えない。
  it('does not let span API failures affect reporting', () => {
    const target = span();
    target.setAttributes = () => {
      throw new Error('setAttributes failed');
    };
    target.setAttribute = () => {
      throw new Error('setAttribute failed');
    };
    const observed = exchange(target);
    expect(() =>
      reportOpenAiRequest(
        {
          temperature: 0.1,
          messages: [{ role: 'user', content: 'secret' }],
        },
        observed.context,
      ),
    ).not.toThrow();
    expect(() => observed.controller.finalize(false)).not.toThrow();
  });

  // 【補足】2 つ目の choice の変換中に例外（Proxy の get で発生）が起きた場合、1 つ目だけの中途半端な出力を
  // 記録せず、出力属性を丸ごと省略する。
  it('omits response content when conversion throws after a partial update', () => {
    const { target, observed } = observe();
    const attempt = reportOpenAiRequest({ messages: [] }, observed.context);
    const brokenMessage = new Proxy(
      {},
      {
        get: () => {
          throw new Error('response conversion failed');
        },
      },
    );
    reportOpenAiResponse(attempt, {
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: 'partial' },
          finish_reason: 'stop',
        },
        {
          index: 1,
          message: brokenMessage,
          finish_reason: 'stop',
        },
      ],
    });

    expect(observed.controller.finalize(true)).toBeUndefined();
    expect(outputOf(target)).toBeUndefined();
  });

  // 【補足】本文記録が無効でも、機密でないパラメーター（temperature）と終了理由（失敗時は 'error'）は記録する。
  it('captures non-sensitive request fields while content capture is off', () => {
    const { target, observed } = observe(false);
    const attempt = reportOpenAiRequest(
      {
        temperature: 0.3,
        messages: [{ role: 'user', content: 'secret' }],
      },
      observed.context,
    );
    reportOpenAiChunk(attempt, chunk('partial'));
    expect(target.attributes['gen_ai.request.temperature']).toBe(0.3);
    expect(inputOf(target)).toBeUndefined();
    expect(observed.controller.finalize(false)).toEqual(['error']);
    expect(outputOf(target)).toBeUndefined();
  });
});
