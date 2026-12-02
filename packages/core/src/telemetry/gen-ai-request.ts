/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 1 回の LLM 呼び出し（llm_request スパン）に対し、プロバイダー固有の
// リクエスト / レスポンスから OTel GenAI 属性（gen_ai.request.* / gen_ai.input.messages /
// gen_ai.output.messages 等）を記録する仕組み（"exchange"）を提供する。
// 全体の流れ:
//   1. loggingContentGenerator.ts が llm_request スパン作成時に createGenAiExchange() を呼び、
//      GenAiExchangeController を OTel Context に登録する（context.with() で有効化）。
//   2. その内側で動くプロバイダー実装（openaiContentGenerator/pipeline.ts、anthropicContentGenerator.ts、
//      llm-content-generator.ts）が、実際に送る直前のリクエスト本文で reportXxxRequest() を呼ぶ。
//      Context から controller を見つけてリクエスト属性を記録し、試行ハンドル（GenAiAttemptHandle）を返す。
//   3. 応答 / チャンクごとに reportXxxResponse() / reportXxxChunk() でハンドル経由で出力を蓄積する。
//   4. 終了時に loggingContentGenerator.ts が controller.finalize() を呼び、gen_ai.output.messages を書き込む。
// 本文の変換ロジックは gen-ai-content.ts にある。テレメトリの失敗が本来の LLM 呼び出しを壊さないよう、
// ほぼ全ての処理を try/catch で包み、失敗時はデバッグログだけ出して黙って諦める。
import {
  context,
  createContextKey,
  ROOT_CONTEXT,
  type Attributes,
  type Context,
  type Span,
} from '@opentelemetry/api';
import {
  extractAnthropicContent,
  extractLlmContent,
  extractOpenAiContent,
  GenAiOutputAccumulator,
  stringifyGenAiJson,
  type GenAiContentAttributes,
} from './gen-ai-content.js';
import { createDebugLogger } from '../utils/debugLogger.js';

type RequestRecord = Record<string, unknown>;
const debugLogger = createDebugLogger('GEN_AI_EXCHANGE');

// 【補足】OTel Context に controller を格納するためのキー。OTel の Context は不変（immutable）な
// キー・値の入れ物で、非同期処理をまたいで「現在の呼び出しの文脈」を伝搬する（Java の ThreadLocal に近いが、
// async/await をまたいでも引き継がれる）。
const requestObserverKey = createContextKey(
  'qwen-code.gen-ai-request-observer',
);
// 【補足】スパンが記録対象外のときに controller の代わりに置く番兵（sentinel）値。これを置くことで、
// 祖先の Context に別の exchange の controller があっても、内側の呼び出しがそれを誤って使わないようにする。
const DISABLED_OBSERVER = Symbol('disabled-gen-ai-exchange');

// 【補足】captureContent: プロンプト・応答本文を記録するか（機密情報を含むため設定で制御）。
// sensitiveAttributeMaxLength: 本文系属性 1 つあたりの最大文字数。超えたら属性ごと省略する。
export interface GenAiExchangeOptions {
  captureContent: boolean;
  sensitiveAttributeMaxLength: number;
}

// 【補足】1 回の API 試行（attempt）を表すハンドル。generation はリトライや追加リクエストごとに増える番号で、
// 古い試行のハンドルから届いた応答を現在の出力に混ぜないための照合に使う。
export interface GenAiAttemptHandle {
  readonly controller: GenAiExchangeController;
  readonly generation: number;
}

// 【補足】createGenAiExchange() の戻り値。context は controller を登録済みの OTel Context。
export interface GenAiExchange {
  context: Context;
  controller: GenAiExchangeController;
}

// 【補足】プロトタイプ由来ではない「自身のプロパティ」だけを読む（継承された値を誤って拾わないため）。
function ownValue(record: RequestRecord, key: string): unknown | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}

function safeInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value)
    ? value
    : undefined;
}

function stopSequences(
  value: unknown,
  allowSingleString: boolean,
): string[] | undefined {
  if (allowSingleString && typeof value === 'string') return [value];
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string'))
    return undefined;
  return [...value];
}

// 【補足】OpenAI 互換リクエストの出力トークン上限を決める。max_tokens / max_completion_tokens /
// max_new_tokens のうち指定されているものがすべて同じ整数のときだけその値を返し、
// 値が食い違う・整数でない場合はどれが効くか不明なので undefined（属性を付けない）にする。
function outputBudget(record: RequestRecord): number | undefined {
  const values = ['max_tokens', 'max_completion_tokens', 'max_new_tokens']
    .map((key) => ownValue(record, key))
    .filter((value) => value !== undefined && value !== null);
  if (values.length === 0) return undefined;

  const integers = values.map(safeInteger);
  if (integers.some((value) => value === undefined)) return undefined;
  const first = integers[0]!;
  return integers.every((value) => value === first) ? first : undefined;
}

function assignNumber(
  attributes: Attributes,
  key: string,
  value: unknown,
): void {
  const number = finiteNumber(value);
  if (number !== undefined) attributes[key] = number;
}

function assignInteger(
  attributes: Attributes,
  key: string,
  value: unknown,
): void {
  const integer = safeInteger(value);
  if (integer !== undefined) attributes[key] = integer;
}

function assignStopSequences(
  attributes: Attributes,
  value: unknown,
  allowSingleString: boolean,
): void {
  const sequences = stopSequences(value, allowSingleString);
  if (sequences !== undefined)
    attributes['gen_ai.request.stop_sequences'] = sequences;
}

// 【補足】以下 3 つの extractXxxRequestAttributes は、リクエストのサンプリング設定などを
// gen_ai.request.* 属性に写す。本文ではないので captureContent に関係なく常に記録される。
// 値の型が不正なものは単に無視する。choice.count は既定値 1 以外のときだけ記録する。
export function extractOpenAiRequestAttributes(request: object): Attributes {
  const record = request as RequestRecord;
  const attributes: Attributes = {};
  const choiceCount = safeInteger(ownValue(record, 'n'));
  if (choiceCount !== undefined && choiceCount !== 1) {
    attributes['gen_ai.request.choice.count'] = choiceCount;
  }
  const maxTokens = outputBudget(record);
  if (maxTokens !== undefined) {
    attributes['gen_ai.request.max_tokens'] = maxTokens;
  }
  assignNumber(
    attributes,
    'gen_ai.request.temperature',
    ownValue(record, 'temperature'),
  );
  assignNumber(attributes, 'gen_ai.request.top_p', ownValue(record, 'top_p'));
  assignNumber(
    attributes,
    'gen_ai.request.frequency_penalty',
    ownValue(record, 'frequency_penalty'),
  );
  assignNumber(
    attributes,
    'gen_ai.request.presence_penalty',
    ownValue(record, 'presence_penalty'),
  );
  assignStopSequences(attributes, ownValue(record, 'stop'), true);
  const reasoningEffort = ownValue(record, 'reasoning_effort');
  if (typeof reasoningEffort === 'string' && reasoningEffort.length > 0) {
    attributes['gen_ai.request.reasoning.level'] = reasoningEffort;
  }
  return attributes;
}

export function extractAnthropicRequestAttributes(request: object): Attributes {
  const record = request as RequestRecord;
  const attributes: Attributes = {};
  assignInteger(
    attributes,
    'gen_ai.request.max_tokens',
    ownValue(record, 'max_tokens'),
  );
  assignNumber(
    attributes,
    'gen_ai.request.temperature',
    ownValue(record, 'temperature'),
  );
  assignNumber(attributes, 'gen_ai.request.top_p', ownValue(record, 'top_p'));
  assignStopSequences(attributes, ownValue(record, 'stop_sequences'), false);
  return attributes;
}

// 【補足】Gemini 形式ではサンプリング設定は config 配下にあり、キー名が camelCase になる。
export function extractLlmRequestAttributes(request: object): Attributes {
  const record = request as RequestRecord;
  const config = ownValue(record, 'config');
  if (typeof config !== 'object' || config === null) return {};
  const configRecord = config as RequestRecord;
  const attributes: Attributes = {};
  const choiceCount = safeInteger(ownValue(configRecord, 'candidateCount'));
  if (choiceCount !== undefined && choiceCount !== 1) {
    attributes['gen_ai.request.choice.count'] = choiceCount;
  }
  assignInteger(
    attributes,
    'gen_ai.request.max_tokens',
    ownValue(configRecord, 'maxOutputTokens'),
  );
  assignNumber(
    attributes,
    'gen_ai.request.temperature',
    ownValue(configRecord, 'temperature'),
  );
  assignNumber(
    attributes,
    'gen_ai.request.top_p',
    ownValue(configRecord, 'topP'),
  );
  assignNumber(
    attributes,
    'gen_ai.request.frequency_penalty',
    ownValue(configRecord, 'frequencyPenalty'),
  );
  assignNumber(
    attributes,
    'gen_ai.request.presence_penalty',
    ownValue(configRecord, 'presencePenalty'),
  );
  assignStopSequences(
    attributes,
    ownValue(configRecord, 'stopSequences'),
    false,
  );
  return attributes;
}

// 【補足】1 つの llm_request スパンに対する GenAI 属性の記録を管理するクラス。
// - requestConsumed: リクエスト属性は最初の試行の分だけ記録する（リトライでは上書きしない）。
// - generation: 試行番号。beginRequest() のたびに増え、出力アキュムレータも作り直す
//   （＝スパンに残る出力は最後の試行のもの）。
// - finalized: finalize() 後は一切スパンに書き込まない。
// - enabled: span.isRecording() の結果。サンプリングで記録されないスパンなら何もしない。
export class GenAiExchangeController {
  private requestConsumed = false;
  private generation = 0;
  private finalized = false;
  private output: GenAiOutputAccumulator;
  private responseConversionFailed = false;

  constructor(
    private readonly span: Span,
    private readonly options: GenAiExchangeOptions,
    private readonly enabled: boolean,
  ) {
    this.output = this.newOutput();
  }

  // 【補足】新しい試行を開始する。reportXxxRequest() から呼ばれ、試行ハンドルを返す。
  // extractRequest / extractContent はプロバイダー別の変換関数（関数を引数で受け取る＝ストラテジーパターン）。
  // 最初の試行のときだけリクエスト属性（と captureContent 時は本文属性）をスパンに設定する。
  beginRequest(
    request: object,
    extractRequest: (request: object) => Attributes,
    extractContent: (request: object) => GenAiContentAttributes,
  ): GenAiAttemptHandle | undefined {
    if (!this.enabled || this.finalized) return undefined;
    const generation = ++this.generation;
    this.output = this.newOutput();
    this.responseConversionFailed = false;

    if (!this.requestConsumed) {
      this.requestConsumed = true;
      const attributes: Attributes = {};
      try {
        Object.assign(attributes, extractRequest(request));
        if (this.options.captureContent) {
          const content = extractContent(request);
          this.assignJsonAttribute(
            attributes,
            'gen_ai.input.messages',
            content.inputMessages,
          );
          this.assignJsonAttribute(
            attributes,
            'gen_ai.system_instructions',
            content.systemInstructions,
          );
          this.assignJsonAttribute(
            attributes,
            'gen_ai.tool.definitions',
            content.toolDefinitions,
          );
        }
      } catch {
        debugLogger.debug('Failed to convert GenAI request attributes');
        // The first snapshot remains consumed when conversion fails.
        // 変換に失敗しても、最初のスナップショット（リクエスト属性の記録機会）は消費済みのままとする。
        // 【補足】つまり後続のリトライのリクエストで代わりに記録し直すことはしない。
      }
      try {
        this.span.setAttributes(attributes);
      } catch {
        debugLogger.debug('Failed to set GenAI request span attributes');
      }
    }

    return { controller: this, generation };
  }

  // 【補足】直前の試行ハンドルを引き継いで次の試行を始める（Context を経由しない）。
  // 渡されたハンドルが最新の試行のものでなければ何もしない。現状は anthropicContentGenerator.ts の
  // フォールバック再送（reportAnthropicFollowingRequest）で使われる。
  beginFollowingRequest(
    handle: GenAiAttemptHandle,
    request: object,
    extractRequest: (request: object) => Attributes,
    extractContent: (request: object) => GenAiContentAttributes,
  ): GenAiAttemptHandle | undefined {
    if (
      handle.controller !== this ||
      handle.generation !== this.generation ||
      this.finalized
    ) {
      return undefined;
    }
    return this.beginRequest(request, extractRequest, extractContent);
  }

  // 【補足】応答 / チャンクを出力アキュムレータに反映する。ハンドルが別 controller・古い試行・finalize 済みの
  // いずれかなら無視する。変換中に例外が起きたら本文を破棄し、finish reason も信用しない（responseConversionFailed）。
  record(
    handle: GenAiAttemptHandle | undefined,
    update: (output: GenAiOutputAccumulator) => void,
  ): void {
    if (
      !handle ||
      handle.controller !== this ||
      handle.generation !== this.generation ||
      this.finalized
    ) {
      return;
    }
    try {
      update(this.output);
    } catch {
      this.output.discardContent();
      this.responseConversionFailed = true;
      debugLogger.debug('Failed to convert GenAI response content');
    }
  }

  /**
   * Stamp one attribute contributed by the provider's HTTP response (headers
   * or a wire field the normalized response drops). Call sites gate on their
   * own conditions; this only enforces that a finalized or foreign-generation
   * attempt cannot still write to the span.
   *
   * 日本語
   * プロバイダーの HTTP 応答（ヘッダー、または正規化後の応答では失われるワイヤー上のフィールド）由来の
   * 属性を 1 つ書き込む。書き込むかどうかの条件判定は呼び出し側が行い、このメソッドは
   * 「finalize 済み、または別世代（別試行）のハンドルからはスパンに書き込めない」ことだけを保証する。
   * 【補足】呼び出し元は openaiContentGenerator/pipeline.ts の reportOpenRouterResponseAttributes()
   * （OpenRouter の generation id や実際のプロバイダー名を記録する）。
   */
  recordResponseAttribute(
    handle: GenAiAttemptHandle | undefined,
    key: string,
    value: string | undefined,
  ): void {
    if (
      !handle ||
      handle.controller !== this ||
      handle.generation !== this.generation ||
      this.finalized ||
      value === undefined
    ) {
      return;
    }
    try {
      this.span.setAttribute(key, value);
    } catch {
      debugLogger.debug(`Failed to set ${key} span attribute`);
    }
  }

  // 【補足】exchange を終了し、gen_ai.output.messages をスパンに書き込んで finish reason 一覧を返す。
  // loggingContentGenerator.ts が成功時は finalize(!cancelled)、失敗時は finalize(false) で呼ぶ。
  // 2 回目以降の呼び出しは何もせず undefined を返す（冪等）。
  finalize(success: boolean): string[] | undefined {
    if (this.finalized) return undefined;
    this.finalized = true;
    let finishReasons: string[] | undefined;
    try {
      const outputMessages = this.output.finalize(success);
      finishReasons = this.responseConversionFailed
        ? undefined
        : this.output.finishReasons;
      if (outputMessages !== undefined) {
        this.span.setAttribute('gen_ai.output.messages', outputMessages);
      }
    } catch {
      debugLogger.debug('Failed to finalize GenAI response attributes');
    } finally {
      this.output = this.newOutput();
    }
    return finishReasons;
  }

  private assignJsonAttribute(
    attributes: Attributes,
    key: string,
    value: unknown,
  ): void {
    if (value === undefined) return;
    let serialized: string | undefined;
    try {
      serialized = stringifyGenAiJson(
        value,
        this.options.sensitiveAttributeMaxLength,
      );
    } catch {
      debugLogger.debug(`Failed to serialize ${key} span attribute`);
      return;
    }
    if (serialized !== undefined) attributes[key] = serialized;
  }

  private newOutput(): GenAiOutputAccumulator {
    return new GenAiOutputAccumulator(
      this.options.captureContent,
      this.options.sensitiveAttributeMaxLength,
    );
  }
}

function disabledFallbackContext(parent: Context): Context {
  // Preserve every other Context behavior through the parent prototype while
  // shadowing key operations so a failed setValue cannot expose an ancestor
  // observer to this exchange.
  //
  // 日本語
  // 親をプロトタイプにすることで Context の他の振る舞いはすべて保ちつつ、キー操作
  // （getValue / setValue / deleteValue）だけを上書きする。これにより setValue が失敗した場合でも、
  // 祖先の Context にある observer（別の exchange の controller）がこの exchange から見えてしまうことを防ぐ。
  // 【補足】createGenAiExchange() で parent.setValue() が例外を投げたときのフォールバック。
  // requestObserverKey の読み取りには常に DISABLED_OBSERVER を返し、requestObserverKey への書き込み・削除は無視する。
  // それ以外のキーの読み書きは親 Context に委譲し、setValue / deleteValue の結果も再びこのフォールバックで包む。
  const fallback = Object.create(parent) as Context;
  fallback.getValue = (key) => {
    if (key === requestObserverKey) return DISABLED_OBSERVER;
    try {
      return parent.getValue(key);
    } catch {
      return undefined;
    }
  };
  fallback.setValue = (key, value) => {
    if (key === requestObserverKey) return fallback;
    try {
      return disabledFallbackContext(parent.setValue(key, value));
    } catch {
      return fallback;
    }
  };
  fallback.deleteValue = (key) => {
    if (key === requestObserverKey) return fallback;
    try {
      return disabledFallbackContext(parent.deleteValue(key));
    } catch {
      return fallback;
    }
  };
  return fallback;
}

// 【補足】exchange を作成し、controller を登録した Context を返す。loggingContentGenerator.ts の
// llm_request スパン作成箇所から呼ばれる。スパンが記録対象外（isRecording() が false）なら
// DISABLED_OBSERVER を登録して、内側の reportXxxRequest() が何もしないようにする。
export function createGenAiExchange(
  parent: Context,
  span: Span,
  options: GenAiExchangeOptions,
): GenAiExchange {
  let enabled = false;
  try {
    enabled = span.isRecording();
  } catch {
    enabled = false;
  }
  const controller = new GenAiExchangeController(span, options, enabled);
  try {
    return {
      context: parent.setValue(
        requestObserverKey,
        enabled ? controller : DISABLED_OBSERVER,
      ),
      controller,
    };
  } catch {
    return {
      context:
        parent === ROOT_CONTEXT
          ? ROOT_CONTEXT
          : disabledFallbackContext(parent),
      controller,
    };
  }
}

/**
 * @deprecated Use createGenAiExchange so response attempts can be finalized.
 *
 * 日本語
 * 非推奨。応答の試行を finalize できるよう createGenAiExchange を使うこと。
 * 【補足】本文記録なし（captureContent: false）でリクエスト属性だけを記録する旧 API。
 */
export function createGenAiRequestObserverContext(
  parent: Context,
  span: Span,
): Context {
  return createGenAiExchange(parent, span, {
    captureContent: false,
    sensitiveAttributeMaxLength: 1,
  }).context;
}

// 【補足】明示された Context（無ければ現在アクティブな Context）から controller を取り出す。
// DISABLED_OBSERVER や未登録の場合は instanceof で弾かれて undefined になる。
function activeController(
  requestContext?: Context,
): GenAiExchangeController | undefined {
  let observer: unknown;
  try {
    observer = (requestContext ?? context.active()).getValue(
      requestObserverKey,
    );
  } catch {
    return undefined;
  }
  return observer instanceof GenAiExchangeController ? observer : undefined;
}

// 【補足】reportXxxRequest() の共通実装。previousAttempt があればそれを引き継ぎ、無ければ Context から
// controller を探して新しい試行を始める。例外は握りつぶして undefined を返す（以後の report は no-op）。
function reportRequest(
  request: object,
  extractRequest: (request: object) => Attributes,
  extractContent: (request: object) => GenAiContentAttributes,
  requestContext?: Context,
  previousAttempt?: GenAiAttemptHandle,
): GenAiAttemptHandle | undefined {
  try {
    if (previousAttempt) {
      return previousAttempt.controller.beginFollowingRequest(
        previousAttempt,
        request,
        extractRequest,
        extractContent,
      );
    }
    return activeController(requestContext)?.beginRequest(
      request,
      extractRequest,
      extractContent,
    );
  } catch {
    return undefined;
  }
}

// 【補足】以下はプロバイダー別の公開 API。reportXxxRequest は送信直前のリクエスト本文で試行を開始し
// （呼び出し元: openaiContentGenerator/pipeline.ts、anthropicContentGenerator.ts、llm-content-generator.ts）、
// reportXxxResponse / reportXxxChunk / reportAnthropicEvent はそのハンドルで応答を蓄積する。
// handle が undefined（exchange 無し・無効）の場合は ?. により何もしない。
export function reportOpenAiRequest(
  request: object,
  requestContext?: Context,
): GenAiAttemptHandle | undefined {
  return reportRequest(
    request,
    extractOpenAiRequestAttributes,
    extractOpenAiContent,
    requestContext,
  );
}

export function reportAnthropicRequest(
  request: object,
  requestContext?: Context,
): GenAiAttemptHandle | undefined {
  return reportRequest(
    request,
    extractAnthropicRequestAttributes,
    extractAnthropicContent,
    requestContext,
  );
}

export function reportAnthropicFollowingRequest(
  request: object,
  previousAttempt: GenAiAttemptHandle | undefined,
): GenAiAttemptHandle | undefined {
  if (!previousAttempt) return undefined;
  return reportRequest(
    request,
    extractAnthropicRequestAttributes,
    extractAnthropicContent,
    undefined,
    previousAttempt,
  );
}

export function reportLlmRequest(
  request: object,
  requestContext?: Context,
): GenAiAttemptHandle | undefined {
  return reportRequest(
    request,
    extractLlmRequestAttributes,
    extractLlmContent,
    requestContext,
  );
}

export function reportOpenAiResponse(
  handle: GenAiAttemptHandle | undefined,
  response: object,
): void {
  handle?.controller.record(handle, (output) =>
    output.recordOpenAiResponse(response),
  );
}

export function reportOpenAiChunk(
  handle: GenAiAttemptHandle | undefined,
  chunk: object,
): void {
  handle?.controller.record(handle, (output) =>
    output.recordOpenAiChunk(chunk),
  );
}

export function reportAnthropicResponse(
  handle: GenAiAttemptHandle | undefined,
  response: object,
): void {
  handle?.controller.record(handle, (output) =>
    output.recordAnthropicResponse(response),
  );
}

export function reportAnthropicEvent(
  handle: GenAiAttemptHandle | undefined,
  event: object,
): void {
  handle?.controller.record(handle, (output) =>
    output.recordAnthropicEvent(event),
  );
}

export function reportLlmResponse(
  handle: GenAiAttemptHandle | undefined,
  response: object,
): void {
  handle?.controller.record(handle, (output) =>
    output.recordLlmResponse(response),
  );
}

export function reportLlmChunk(
  handle: GenAiAttemptHandle | undefined,
  chunk: object,
): void {
  handle?.controller.record(handle, (output) => output.recordLlmChunk(chunk));
}
