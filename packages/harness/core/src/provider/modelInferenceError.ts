/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  ClientError,
  INCOMPLETE_STREAM_CODE,
  MALFORMED_RESPONSE_CODE,
  NETWORK_FAILURE_CODE,
} from '../client/clientError.js';
import type { QoderApiErrorDetails } from '../protocol/provider/qoder-api-error.js';

// 【補足】このファイルの役割: LLM 推論（inference）失敗を表す統一例外 ModelInferenceError と、
// 下位層のエラー（HTTP クライアントの ClientError など）をその意味的分類（kind）に変換する関数群。
// プロバイダー（impl/customModelProvider.ts、qoder/qoderProvider.ts）が分類関数を持ち、
// modelStreamResponseFactory.ts が出口で ModelInferenceError に包む。消費側
// （model-request/stream-interruption.ts、compression-v2/fork-compact.ts など）は kind を見て
// 「履歴圧縮して再試行」「再ログイン」「待って再試行」などの対応を決める。

/** 推理失败的语义分类：消费方据此决定压缩、提示额度、重新登录或放弃。 （推論失敗の意味的分類。利用側はこれを見て、圧縮・利用枠の案内・再ログイン・断念などを決める） */
// 【補足】prompt_too_long=コンテキスト超過、quota_exhausted=利用枠切れ、auth=認証失敗、
// rate_limited=レート制限、protocol=応答が解釈不能、network=接続失敗・ストリーム途切れ。
export type ModelInferenceErrorKind =
  | 'prompt_too_long'
  | 'quota_exhausted'
  | 'auth'
  | 'rate_limited'
  | 'model_not_found'
  | 'invalid_request'
  | 'server'
  | 'network'
  | 'protocol'
  | 'unknown';

/**
 * 失败发生在已向消费方吐出事件之前还是之后：之后失败时消费方已渲染部分内容，
 * 不能当作未发生而透明重放。
 *
 * 日本語
 * 失敗が、利用側へイベントを出力する前に起きたか後に起きたか。後で失敗した場合、利用側は
 * すでに一部の内容を描画しているので、何も起きなかったものとして透過的に再実行してはならない。
 * 【補足】before_output なら自動リトライしても画面上の重複は起きないが、after_output だと
 * 途中まで表示した応答が二重になるため、リトライ判断で区別する。
 */
export type ModelInferenceErrorPhase = 'before_output' | 'after_output';

/** Provider 对一个内部错误的语义映射；phase 与 cause 由出口统一补齐。 （プロバイダーが内部エラーを意味的に分類した結果。phase と cause は出口で一括して補う） */
export interface ModelInferenceErrorDetail {
  readonly kind: ModelInferenceErrorKind;
  /** 缺省沿用原错误 message，保证按文本识别的下游判定不变。 （省略時は元のエラーの message を使う。文字列で判定する下流の挙動を変えないため） */
  readonly message?: string;
  /** HTTP 或业务信封状态码；字段名取 `status`，与 getErrorStatus 等读取口径一致。 （HTTP またはエラー本文の状態コード。getErrorStatus などの読み取り方と揃えるためフィールド名は `status`） */
  readonly status?: number;
  /** 上游原样的错误码，不做归一。 （上流のエラーコードをそのまま保持し、正規化しない） */
  readonly code?: string;
  // 【補足】サーバーが指示した再試行までの待ち時間（ミリ秒）と、問い合わせ用のリクエスト ID。
  readonly retryAfterMs?: number;
  readonly requestId?: string;
  /** 服务端结构化错误说明；展示层据此透传原文而非本地包装文案。 （サーバーからの構造化エラー説明。表示層はローカルの定型文ではなくこの原文をそのまま見せる） */
  readonly qoderApiError?: QoderApiErrorDetails;
}

/** Provider 私有映射表：只有 provider 知道自家 wire 错误码的含义。 （プロバイダー固有の分類関数。自分の通信上（wire）のエラーコードの意味を知っているのはプロバイダーだけ） */
export type ModelInferenceErrorClassifier = (
  error: unknown,
) => ModelInferenceErrorDetail;

// 【補足】コンストラクタ引数。分類結果（Detail）に、出口で決まる phase と元例外 cause を加えたもの。
export interface ModelInferenceErrorOptions extends ModelInferenceErrorDetail {
  readonly phase: ModelInferenceErrorPhase;
  readonly cause?: unknown;
}

/**
 * inference 的异常契约：`events` 迭代抛出与 `completed` reject 的只会是本类型
 * 或 AbortError；ClientError 等实现细节只在 provider 内部流转，原样挂在 cause 上。
 *
 * 日本語
 * inference の例外契約: `events` の反復中に投げられる例外と `completed` の reject 理由は、
 * この型か AbortError（中断）のどちらかに限られる。ClientError などの実装詳細はプロバイダー内部
 * だけで扱い、そのまま cause に付けておく。
 * 【補足】`super(message, { cause })` は ES2022 の Error cause 機能（Java の例外チェーン
 * `new Exception(msg, cause)` に相当）。任意フィールドは値があるときだけ代入している。
 */
export class ModelInferenceError extends Error {
  readonly kind: ModelInferenceErrorKind;
  readonly phase: ModelInferenceErrorPhase;
  readonly status?: number;
  readonly code?: string;
  readonly retryAfterMs?: number;
  readonly requestId?: string;
  readonly qoderApiError?: QoderApiErrorDetails;

  constructor(message: string, options: ModelInferenceErrorOptions) {
    super(
      message,
      options.cause !== undefined ? { cause: options.cause } : undefined,
    );
    this.name = 'ModelInferenceError';
    this.kind = options.kind;
    this.phase = options.phase;
    if (options.status !== undefined) this.status = options.status;
    if (options.code !== undefined) this.code = options.code;
    if (options.retryAfterMs !== undefined) {
      this.retryAfterMs = options.retryAfterMs;
    }
    if (options.requestId !== undefined) this.requestId = options.requestId;
    if (options.qoderApiError !== undefined) {
      this.qoderApiError = options.qoderApiError;
    }
  }
}

/** Find the Provider failure through lifecycle wrappers without reclassifying it. （ライフサイクル層のラッパー例外をたどってプロバイダー由来の失敗を探す。再分類はしない） */
// 【補足】error.cause を順にたどり、最初に見つかった ModelInferenceError を返す。
// 循環参照対策に訪問済み Set を持ち、無限ループ防止に最大 16 段で打ち切る。
export function findModelInferenceError(
  error: unknown,
): ModelInferenceError | undefined {
  const seen = new Set<object>();
  let current = error;
  while (
    typeof current === 'object' &&
    current !== null &&
    !seen.has(current) &&
    seen.size < 16
  ) {
    if (current instanceof ModelInferenceError) return current;
    seen.add(current);
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

// 【補足】各社 API の「入力が長すぎる」エラー文によく含まれる断片。ステータスコードだけでは
// 判別できない場合に、メッセージ文字列（小文字化して部分一致）から prompt_too_long を推定する。
// prompt_too_long と分かれば、呼び出し側は履歴を圧縮（compact）して再試行できる。
const PROMPT_TOO_LONG_MESSAGE_FRAGMENTS = [
  'too many tokens',
  'exceeds the limit',
  'token limit',
  'prompt is too long',
  'prompt exceeds max length',
  'input is too long',
  'exceed the configured limit',
  'context_length_exceeded',
  'maximum context length',
  'request payload size exceeds',
  'content too large',
  'range of input length should be',
] as const;

export function isPromptTooLongMessage(message: string): boolean {
  const lower = message.toLowerCase();
  return (
    PROMPT_TOO_LONG_MESSAGE_FRAGMENTS.some((fragment) =>
      lower.includes(fragment),
    ) ||
    (lower.includes('invalid_argument') && lower.includes('token'))
  );
}

/** OpenAI / Anthropic 公开协议里语义明确的错误码（流内错误帧没有 HTTP 状态码可用）。 （OpenAI / Anthropic の公開プロトコルで意味が明確なエラーコード。ストリーム途中のエラーフレームには HTTP ステータスが無いため、コードで判別する） */
const WIRE_CODE_KINDS = new Map<string, ModelInferenceErrorKind>([
  ['context_length_exceeded', 'prompt_too_long'],
  ['context_window_exceeded', 'prompt_too_long'],
  ['model_context_window_exceeded', 'prompt_too_long'],
  ['insufficient_quota', 'quota_exhausted'],
  ['authentication_error', 'auth'],
  ['permission_error', 'auth'],
  ['invalid_api_key', 'auth'],
  ['rate_limit_error', 'rate_limited'],
  ['rate_limit_exceeded', 'rate_limited'],
  ['overloaded_error', 'server'],
  ['api_error', 'server'],
  ['server_error', 'server'],
  ['not_found_error', 'model_not_found'],
  ['model_not_found', 'model_not_found'],
  ['invalid_request_error', 'invalid_request'],
]);

/** Client 层自己的分类码：响应无法解码、连接失败。 （HTTP クライアント層独自の分類コード: 応答を解読できない、接続失敗） */
const CLIENT_CODE_KINDS = new Map<string, ModelInferenceErrorKind>([
  [MALFORMED_RESPONSE_CODE, 'protocol'],
  [NETWORK_FAILURE_CODE, 'network'],
  [INCOMPLETE_STREAM_CODE, 'network'],
]);

/** 通用 HTTP 状态映射：provider 无私有语义时的兜底。 （汎用の HTTP ステータス対応表。プロバイダー固有の意味が無い場合の最終手段） */
export function inferenceErrorKindFromStatus(
  status: number | undefined,
): ModelInferenceErrorKind {
  if (status === undefined) return 'unknown';
  if (status === 413) return 'prompt_too_long';
  if (status === 401 || status === 403) return 'auth';
  if (status === 402) return 'quota_exhausted';
  if (status === 404) return 'model_not_found';
  if (status === 429) return 'rate_limited';
  if (status === 408 || status >= 500) return 'server';
  if (status >= 400) return 'invalid_request';
  return 'unknown';
}

/**
 * 默认映射：先认 Client 层分类码，再读 ClientError 的错误码、状态码与错误体里的通用
 * `code`/`message` 信封，错误码优先于状态码；普通错误通过状态和消息兜底分类。
 *
 * 日本語
 * 既定の分類: まずクライアント層の分類コードを見て、次に ClientError のエラーコード・ステータス
 * コード・エラー本文の汎用 `code`/`message` 包み（envelope）を読む。エラーコードはステータスより優先。
 * ClientError 以外の普通のエラーは、ステータスとメッセージで最終的に分類する。
 *
 * 【補足】処理の流れ:
 * 1. ClientError でなければ、`status` プロパティとメッセージだけで分類する。
 * 2. ClientError のコードが MALFORMED_RESPONSE / NETWORK_FAILURE / INCOMPLETE_STREAM なら protocol / network。
 * 3. それ以外は応答本文を JSON 解析し、code → WIRE_CODE_KINDS、無ければ HTTP ステータスで kind を決める。
 * 4. kind が invalid_request / unknown でもメッセージが「長すぎる」系なら prompt_too_long に格上げ。
 * 5. 本文の message が元のメッセージに含まれていなければ連結し、詳細を失わないようにする。
 */
export function classifyClientError(error: unknown): ModelInferenceErrorDetail {
  if (!(error instanceof ClientError)) {
    const status =
      typeof error === 'object' && error !== null && 'status' in error &&
      typeof error.status === 'number' ? error.status : undefined;
    const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
    const kind = inferenceErrorKindFromStatus(status);
    return {
      kind: (kind === 'invalid_request' || kind === 'unknown') && isPromptTooLongMessage(message)
        ? 'prompt_too_long' : kind,
      ...(status !== undefined ? { status } : {}),
    };
  }
  const clientKind =
    error.code !== undefined ? CLIENT_CODE_KINDS.get(error.code) : undefined;
  if (clientKind !== undefined) {
    return {
      kind: clientKind,
      status: error.statusCode,
      code: error.code,
      requestId: error.requestId,
    };
  }
  const status = error.statusCode;
  const body = parseErrorBody(error.responseBody);
  const code = body.code ?? error.code;
  const kind =
    (code !== undefined
      ? WIRE_CODE_KINDS.get(code.toLowerCase())
      : undefined) ?? inferenceErrorKindFromStatus(status);
  return {
    kind:
      (kind === 'invalid_request' || kind === 'unknown') &&
      isPromptTooLongMessage(body.message ?? error.message)
        ? 'prompt_too_long'
        : kind,
    message:
      body.message && !error.message.includes(body.message)
        ? `${error.message}: ${body.message}`
        : undefined,
    status,
    code,
    requestId: error.requestId,
  };
}

/** 解析 `{code,message}` 或 `{error:{code,message}}` 两种常见错误信封。 （よくある 2 種類のエラー包み `{code,message}` と `{error:{code,message}}` を解析する。JSON でなければ空オブジェクト） */
function parseErrorBody(body: string | undefined): {
  code?: string;
  message?: string;
} {
  if (!body) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(body) as unknown;
  } catch {
    return {};
  }
  if (typeof parsed !== 'object' || parsed === null) return {};
  const root = parsed as Record<string, unknown>;
  const inner = root['error'];
  const envelope =
    typeof inner === 'object' && inner !== null
      ? (inner as Record<string, unknown>)
      : root;
  const code = envelope['code'];
  const message = envelope['message'] ?? root['message'];
  return {
    code:
      typeof code === 'string' || typeof code === 'number'
        ? String(code)
        : undefined,
    message: typeof message === 'string' ? message : undefined,
  };
}
