/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { ROOT_CONTEXT, type Attributes, type Span } from '@opentelemetry/api';
import {
  createGenAiExchange,
  createGenAiRequestObserverContext,
  extractAnthropicRequestAttributes,
  extractLlmRequestAttributes,
  extractOpenAiRequestAttributes,
  reportOpenAiRequest,
} from './gen-ai-request.js';

// 【補足】このファイルの役割: gen-ai-request.ts のうち「リクエストのパラメーター属性」と「レスポンス属性」部分の単体テスト。
// - extract*RequestAttributes(): 各プロバイダー（OpenAI 互換 / Anthropic / Gemini）のリクエスト本文から、
//   temperature や max_tokens などを OTel GenAI 規約の gen_ai.request.* 属性へ変換する。
//   不正値・曖昧な値（別名が食い違う等）は推測せずに省略する。
// - createGenAiRequestObserverContext() / reportOpenAiRequest(): リトライがあっても最初のリクエストだけを記録する観測機構。
// - controller.recordResponseAttribute(): 応答側の追加属性（例: OpenRouter が実際に使った提供元）を、
//   有効な試行ハンドルからだけ書き込めるようにする。
// 本番の呼び出し元は loggingContentGenerator.ts と各プロバイダーの ContentGenerator 実装。

// 【補足】属性の書き込みを attributes に記録するスパンのモック。recording=false で記録対象外、throws=true で書き込み時に例外。
function createSpan(options: { recording?: boolean; throws?: boolean } = {}): {
  span: Span;
  attributes: Attributes;
} {
  const attributes: Attributes = {};
  const span = {
    isRecording: () => options.recording ?? true,
    setAttributes: (values: Attributes) => {
      if (options.throws) throw new Error('setAttributes failed');
      Object.assign(attributes, values);
      return span;
    },
    setAttribute: (key: string, value: unknown) => {
      if (options.throws) throw new Error('setAttribute failed');
      attributes[key] = value as Attributes[string];
      return span;
    },
  } as unknown as Span;
  return { span, attributes };
}

describe('GenAI request attribute extraction', () => {
  // 【補足】OpenAI 互換リクエストの各フィールドと属性名の対応（n → choice.count、stop → stop_sequences 配列 など）。
  // temperature: 0 のような falsy な値も正しく記録されることを含めて確認する。
  it('extracts all OpenAI-compatible fields', () => {
    expect(
      extractOpenAiRequestAttributes({
        n: 3,
        max_completion_tokens: 512,
        temperature: 0,
        top_p: 0.9,
        frequency_penalty: -0.25,
        presence_penalty: 0.5,
        stop: 'done',
        reasoning_effort: 'high',
      }),
    ).toEqual({
      'gen_ai.request.choice.count': 3,
      'gen_ai.request.max_tokens': 512,
      'gen_ai.request.temperature': 0,
      'gen_ai.request.top_p': 0.9,
      'gen_ai.request.frequency_penalty': -0.25,
      'gen_ai.request.presence_penalty': 0.5,
      'gen_ai.request.stop_sequences': ['done'],
      'gen_ai.request.reasoning.level': 'high',
    });
  });

  // 【補足】出力トークン上限は提供元によって max_tokens / max_completion_tokens / max_new_tokens と名前が違う。
  // どれでも gen_ai.request.max_tokens にまとめ、複数指定されていても値が一致すればよい。
  it.each([
    ['max_tokens', { max_tokens: 11 }],
    ['max_completion_tokens', { max_completion_tokens: 11 }],
    ['max_new_tokens', { max_new_tokens: 11 }],
    [
      'matching aliases',
      { max_tokens: 11, max_completion_tokens: 11, max_new_tokens: 11 },
    ],
  ])('maps the %s output budget', (_name, request) => {
    expect(extractOpenAiRequestAttributes(request)).toEqual({
      'gen_ai.request.max_tokens': 11,
    });
  });

  // 【補足】別名同士で値が食い違う・整数でない・NaN・安全な整数範囲外の場合は、どれが本当か分からないので記録しない。
  it.each([
    { max_tokens: 10, max_completion_tokens: 11 },
    { max_tokens: 10, max_completion_tokens: 10.5 },
    { max_tokens: 10, max_new_tokens: Number.NaN },
    { max_tokens: Number.MAX_SAFE_INTEGER + 1 },
  ])('omits ambiguous or invalid output budgets', (request) => {
    expect(extractOpenAiRequestAttributes(request)).toEqual({});
  });

  // 【補足】n=1 は既定値なので規約に従い省略する。0 や負数は不自然でも、送った値そのものとして記録する。
  it('omits choice count one but preserves other safe integers', () => {
    expect(extractOpenAiRequestAttributes({ n: 1 })).toEqual({});
    expect(extractOpenAiRequestAttributes({ n: 0 })).toEqual({
      'gen_ai.request.choice.count': 0,
    });
    expect(extractOpenAiRequestAttributes({ n: -1 })).toEqual({
      'gen_ai.request.choice.count': -1,
    });
  });

  it('omits invalid numbers and nullish values', () => {
    expect(
      extractOpenAiRequestAttributes({
        temperature: Number.NaN,
        top_p: Number.POSITIVE_INFINITY,
        frequency_penalty: '0.1',
        presence_penalty: null,
        max_tokens: undefined,
      }),
    ).toEqual({});
  });

  // 【補足】Object.create(proto) で作ったオブジェクトは、proto のプロパティを継承（プロトタイプチェーン）で読めてしまう。
  // リクエスト本文として実際に送られるのは自身のプロパティ（own property）だけなので、継承分は無視することを確認する。
  it('requires own properties', () => {
    const request = Object.create({
      n: 2,
      max_tokens: 50,
      temperature: 0.2,
      stop: ['inherited'],
      reasoning_effort: 'high',
    }) as Record<string, unknown>;
    request['top_p'] = 0.8;
    expect(extractOpenAiRequestAttributes(request)).toEqual({
      'gen_ai.request.top_p': 0.8,
    });
  });

  // 【補足】reasoning_effort（推論の強さ）は提供元ごとに値が異なるので、正規化せず文字列をそのまま記録する。
  it.each([
    'low',
    'medium',
    'high',
    'minimal',
    'xhigh',
    'max',
    'none',
    'custom',
  ])('preserves the exact reasoning effort %s', (reasoningEffort) => {
    expect(
      extractOpenAiRequestAttributes({ reasoning_effort: reasoningEffort }),
    ).toEqual({ 'gen_ai.request.reasoning.level': reasoningEffort });
  });

  // 【補足】空文字や文字列以外は記録しない。%j はテスト名に値を JSON 形式で埋め込む指定。
  it.each([undefined, null, '', 1, false, [], {}])(
    'omits invalid reasoning effort %j',
    (reasoningEffort) => {
      expect(
        extractOpenAiRequestAttributes({ reasoning_effort: reasoningEffort }),
      ).toEqual({});
    },
  );

  // 【補足】提供元独自の入れ子フィールド（reasoning.effort）からは推測しない（トップレベルの reasoning_effort のみ）。
  it('does not infer reasoning effort from nested provider fields', () => {
    expect(
      extractOpenAiRequestAttributes({ reasoning: { effort: 'high' } }),
    ).toEqual({});
  });

  // 【補足】停止シーケンスは配列のコピーを記録する（toBe で別オブジェクトであることを確認）。元の配列が後で
  // 変更されても属性が変わらないようにするため。文字列以外を含む配列は記録しない。
  it('preserves and copies valid stop sequences', () => {
    const stop = ['one', 'two'];
    const attributes = extractOpenAiRequestAttributes({ stop });
    expect(attributes).toEqual({
      'gen_ai.request.stop_sequences': ['one', 'two'],
    });
    expect(attributes['gen_ai.request.stop_sequences']).not.toBe(stop);
    expect(extractOpenAiRequestAttributes({ stop: [] })).toEqual({
      'gen_ai.request.stop_sequences': [],
    });
    expect(extractOpenAiRequestAttributes({ stop: ['one', 2] })).toEqual({});
  });

  // 【補足】Anthropic API には frequency/presence penalty が無いので、本文に入っていても記録しない。
  it('extracts Anthropic fields without unsupported penalties', () => {
    expect(
      extractAnthropicRequestAttributes({
        max_tokens: 0,
        temperature: -0.1,
        top_p: 1,
        stop_sequences: ['done'],
        frequency_penalty: 0.2,
        presence_penalty: 0.3,
      }),
    ).toEqual({
      'gen_ai.request.max_tokens': 0,
      'gen_ai.request.temperature': -0.1,
      'gen_ai.request.top_p': 1,
      'gen_ai.request.stop_sequences': ['done'],
    });
  });

  // 【補足】Gemini 形式では生成パラメーターは config の中にある。トップレベルの candidateCount（99）は無視し、
  // 実際に送られる config 側の値を使う。
  it('extracts fields from the final Gemini config', () => {
    expect(
      extractLlmRequestAttributes({
        candidateCount: 99,
        config: {
          candidateCount: 2,
          maxOutputTokens: -1,
          temperature: 1,
          topP: 0.95,
          frequencyPenalty: 0,
          presencePenalty: -0.2,
          stopSequences: [],
        },
      }),
    ).toEqual({
      'gen_ai.request.choice.count': 2,
      'gen_ai.request.max_tokens': -1,
      'gen_ai.request.temperature': 1,
      'gen_ai.request.top_p': 0.95,
      'gen_ai.request.frequency_penalty': 0,
      'gen_ai.request.presence_penalty': -0.2,
      'gen_ai.request.stop_sequences': [],
    });
  });

  it('omits invalid Gemini config shapes', () => {
    expect(extractLlmRequestAttributes({ config: null })).toEqual({});
    expect(extractLlmRequestAttributes({ config: 'invalid' })).toEqual({});
  });
});

// 【補足】リクエスト観測の規則: リトライや fallback で同じスパン内に複数回リクエストしても、
// 属性に書くのは最初の 1 回分だけ（最初が空や失敗でも、その 1 回で「消費済み」になる）。
describe('GenAI request observer', () => {
  // 【補足】最初のリクエストが空 {} なので何も記録されず、2 回目の値も書かれない。
  it('records only the first request snapshot', () => {
    const { span, attributes } = createSpan();
    const requestContext = createGenAiRequestObserverContext(
      ROOT_CONTEXT,
      span,
    );

    reportOpenAiRequest({}, requestContext);
    reportOpenAiRequest(
      { temperature: 0.5, reasoning_effort: 'high' },
      requestContext,
    );

    expect(attributes).toEqual({});
  });

  // 【補足】reasoning_effort も最初の値（high）が残り、後の試行で上書き・削除されない。
  it('retains the first reasoning effort across request attempts', () => {
    const { span, attributes } = createSpan();
    const requestContext = createGenAiRequestObserverContext(
      ROOT_CONTEXT,
      span,
    );

    reportOpenAiRequest({ reasoning_effort: 'high' }, requestContext);
    reportOpenAiRequest({ reasoning_effort: 'low' }, requestContext);
    reportOpenAiRequest({}, requestContext);

    expect(attributes).toEqual({ 'gen_ai.request.reasoning.level': 'high' });
  });

  // 【補足】最初のリクエストの解析が例外で失敗しても、2 回目の値で代わりに記録しない（最初の 1 回は消費済み）。
  it('consumes the first snapshot when extraction fails', () => {
    const { span, attributes } = createSpan();
    const requestContext = createGenAiRequestObserverContext(
      ROOT_CONTEXT,
      span,
    );
    const brokenRequest = new Proxy(
      {},
      {
        getOwnPropertyDescriptor: () => {
          throw new Error('property inspection failed');
        },
      },
    );

    reportOpenAiRequest(brokenRequest, requestContext);
    reportOpenAiRequest({ temperature: 0.5 }, requestContext);

    expect(attributes).toEqual({});
  });

  // 【補足】別々の Context に紐づく観測者同士で値が混ざらない。
  it('keeps concurrent observer contexts isolated', () => {
    const first = createSpan();
    const second = createSpan();
    const firstContext = createGenAiRequestObserverContext(
      ROOT_CONTEXT,
      first.span,
    );
    const secondContext = createGenAiRequestObserverContext(
      ROOT_CONTEXT,
      second.span,
    );

    reportOpenAiRequest(
      { temperature: 0.1, reasoning_effort: 'high' },
      firstContext,
    );
    reportOpenAiRequest({ temperature: 0.9 }, secondContext);

    expect(first.attributes).toEqual({
      'gen_ai.request.temperature': 0.1,
      'gen_ai.request.reasoning.level': 'high',
    });
    expect(second.attributes).toEqual({
      'gen_ai.request.temperature': 0.9,
    });
  });

  // 【補足】記録しないスパン（サンプリング対象外）には観測者を登録しない（無駄な変換処理を避ける）。
  it('does not install an observer for a non-recording span', () => {
    const { span, attributes } = createSpan({ recording: false });
    const requestContext = createGenAiRequestObserverContext(
      ROOT_CONTEXT,
      span,
    );
    reportOpenAiRequest({ temperature: 0.5 }, requestContext);
    expect(attributes).toEqual({});
  });

  // 【補足】Context の setValue/getValue が例外を投げても、呼び出し側（LLM 呼び出し）に例外を伝えない。
  it('does not let context failures escape', () => {
    const { span } = createSpan();
    const brokenParent = {
      setValue: () => {
        throw new Error('setValue failed');
      },
    } as unknown as typeof ROOT_CONTEXT;
    expect(() =>
      createGenAiRequestObserverContext(brokenParent, span),
    ).not.toThrow();

    const brokenReporterContext = {
      getValue: () => {
        throw new Error('getValue failed');
      },
    } as unknown as typeof ROOT_CONTEXT;
    expect(() =>
      reportOpenAiRequest({ temperature: 0.5 }, brokenReporterContext),
    ).not.toThrow();
  });

  it('does not let span failures escape', () => {
    const { span } = createSpan({ throws: true });
    const requestContext = createGenAiRequestObserverContext(
      ROOT_CONTEXT,
      span,
    );
    expect(() =>
      reportOpenAiRequest({ temperature: 0.5 }, requestContext),
    ).not.toThrow();
  });

  // 【補足】テレメトリ無効時など観測者が登録されていない Context でも安全に呼べる。
  it('does nothing without an observer', () => {
    expect(() =>
      reportOpenAiRequest({ temperature: 0.5 }, ROOT_CONTEXT),
    ).not.toThrow();
  });
});

// 【補足】controller.recordResponseAttribute(ハンドル, 属性名, 値) のテスト。応答ヘッダーなどから得た追加情報
// （例: OpenRouter が実際に振り分けた提供元 'openrouter.provider'）をスパンに書く。
// ハンドルには「どのコントローラーの、何回目（generation）の試行か」が入っており、
// 古い試行や別のコントローラーのハンドルからの書き込みを拒否する。
describe('GenAI response attributes', () => {
  /** A live observer whose span collects attributes, plus its handle. （属性を集めるスパンを持つ有効な観測者と、その試行ハンドル） */
  function observed() {
    const { span, attributes } = createSpan();
    const exchange = createGenAiExchange(ROOT_CONTEXT, span, {
      captureContent: false,
      sensitiveAttributeMaxLength: 1024,
    });
    const handle = reportOpenAiRequest({}, exchange.context);
    return { span, attributes, controller: exchange.controller, handle };
  }

  it('writes a response attribute onto the span', () => {
    const { attributes, controller, handle } = observed();
    controller.recordResponseAttribute(
      handle,
      'openrouter.provider',
      'Parasail',
    );
    expect(attributes).toEqual({ 'openrouter.provider': 'Parasail' });
  });

  // 【補足】同じ試行内で複数回書いた場合は後の値で上書きする（実際に応答した試行の値を残すため）。
  it('overwrites an earlier value so a retry reports the answering attempt', () => {
    const { attributes, controller, handle } = observed();
    controller.recordResponseAttribute(handle, 'openrouter.provider', 'Stale');
    controller.recordResponseAttribute(handle, 'openrouter.provider', 'Fresh');
    expect(attributes['openrouter.provider']).toBe('Fresh');
  });

  it('ignores an undefined value', () => {
    const { attributes, controller, handle } = observed();
    controller.recordResponseAttribute(
      handle,
      'openrouter.provider',
      undefined,
    );
    expect(attributes).toStrictEqual({});
  });

  it('ignores a missing handle', () => {
    const { attributes, controller } = observed();
    expect(() =>
      controller.recordResponseAttribute(undefined, 'openrouter.provider', 'x'),
    ).not.toThrow();
    expect(attributes).toEqual({});
  });

  it('refuses a handle from an earlier generation', () => {
    // The retry path reuses one span, so a stale handle and a live one have
    // the same controller: only the generation tells them apart, and the
    // foreign-controller case below cannot exercise that check.
    // リトライ経路では 1 つのスパンを使い回すので、古いハンドルと有効なハンドルは同じコントローラーを持つ。
    // 両者を区別できるのは世代（generation）だけであり、下の「別コントローラー」のケースではこの検査を確認できない。
    const { span, attributes } = createSpan();
    const exchange = createGenAiExchange(ROOT_CONTEXT, span, {
      captureContent: false,
      sensitiveAttributeMaxLength: 1024,
    });
    const stale = reportOpenAiRequest({}, exchange.context);
    reportOpenAiRequest({}, exchange.context);
    exchange.controller.recordResponseAttribute(
      stale,
      'openrouter.provider',
      'stale',
    );
    expect(attributes['openrouter.provider']).toBeUndefined();
  });

  it('refuses a handle from a different controller', () => {
    const { attributes, controller, handle } = observed();
    const exchange = createGenAiExchange(ROOT_CONTEXT, createSpan().span, {
      captureContent: false,
      sensitiveAttributeMaxLength: 1024,
    });
    controller.recordResponseAttribute(handle, 'openrouter.provider', 'ok');
    // A foreign controller's handle must not reach this controller's span.
    // 別のコントローラーのハンドルが、このコントローラーのスパンに書き込めてはならない。
    exchange.controller.recordResponseAttribute(
      handle,
      'openrouter.provider',
      'foreign',
    );
    expect(attributes).toEqual({ 'openrouter.provider': 'ok' });
  });

  it('refuses a same-generation handle owned by another controller', () => {
    // Both exchanges open one attempt, so both handles carry generation 1 and
    // only the controller identity separates them. Without that check the
    // write would land on this exchange's span.
    // どちらの exchange も試行を 1 回ずつ開始しているので、両方のハンドルは世代 1 を持ち、区別できるのは
    // コントローラーの同一性だけになる。その検査が無ければ、書き込みがこの exchange のスパンに入ってしまう。
    const first = observed();
    const second = observed();
    first.controller.recordResponseAttribute(
      second.handle,
      'openrouter.provider',
      'foreign',
    );
    expect(first.attributes).toEqual({});
  });

  // 【補足】finalize() 後はスパンが終了済みの可能性があるので、書き込みを拒否する。
  it('refuses to write after the exchange is finalized', () => {
    const { attributes, controller, handle } = observed();
    controller.finalize(true);
    controller.recordResponseAttribute(handle, 'openrouter.provider', 'late');
    expect(attributes['openrouter.provider']).toBeUndefined();
  });

  it('does not let span failures escape', () => {
    const { span } = createSpan({ throws: true });
    const exchange = createGenAiExchange(ROOT_CONTEXT, span, {
      captureContent: false,
      sensitiveAttributeMaxLength: 1024,
    });
    const handle = reportOpenAiRequest({}, exchange.context);
    expect(() =>
      exchange.controller.recordResponseAttribute(
        handle,
        'openrouter.provider',
        'x',
      ),
    ).not.toThrow();
  });
});
