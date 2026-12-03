/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { APIError as AnthropicAPIError } from '@anthropic-ai/sdk';
import { APIError, APIUserAbortError } from 'openai';
import { describe, expect, it } from 'vitest';
import { AuthType } from '../core/contentGenerator.js';
import {
  classifyRetryError,
  isFallbackEligible,
  isRetryableUpstreamError,
  RETRY_DIAGNOSTIC_REASONS,
  toRetryDiagnostics,
  type RetryErrorClassificationContext,
  type RetryErrorDiagnosis,
} from './retryErrorClassification.js';

// 【補足】このファイルの役割: retryErrorClassification.ts の classifyRetryError（エラーを種別 kind と
// 診断 diagnosis = 'retryable' / 'fail-fast' / 'unknown' に分類する）と、その周辺関数
// （isFallbackEligible / isRetryableUpstreamError / toRetryDiagnostics）の単体テスト。
// 分類結果は retry.ts（retryWithBackoff の再試行可否）と core/llm-chat.ts（ストリームの再試行・モデルの
// フォールバック判定・ログ）で使われるため、誤分類すると「回復できる障害でセッションが止まる」または
// 「回復しないエラーを延々と再試行する」という問題に直結する。
// OpenAI / Anthropic SDK の本物のエラークラス（APIError 等）や、実際に観測されたエラーメッセージを使って、
// 「どの形のエラーが、どの kind / diagnosis / reason になるべきか」を 1 つずつ固定している。

/** Asserts `error` (with `context`) classifies to a match of `expected`. （`error` を（`context` 付きで）分類した結果が `expected` に一致することを検証する。） */
function expectVerdict(
  error: unknown,
  expected: object,
  context?: RetryErrorClassificationContext,
) {
  expect(classifyRetryError(error, context)).toMatchObject(expected);
}

/** Classifies a plain `{ status, message }` body; asserts the whole HTTP verdict. （素の `{ status, message }` 本文を分類し、HTTP としての判定結果全体を検証する。） */
function expectHttp(
  status: number,
  message: string,
  diagnosis: RetryErrorDiagnosis,
  reason: string,
) {
  const verdict = { kind: 'http', diagnosis, statusCode: status, reason };
  expectVerdict({ status, message }, verdict);
}

/** The `ECONNRESET` socket error SDKs nest as a `cause`. （SDK が `cause` として入れ子にする `ECONNRESET` のソケットエラー。） */
const socketReset = () =>
  Object.assign(new Error('socket reset'), {
    code: 'ECONNRESET',
  });

/**
 * The error the Anthropic SDK raises for a mid-stream SSE failure frame:
 * `APIError.generate(undefined, ..., sse.data, createResponseHeaders(...))`
 * (streaming.mjs). `createResponseHeaders` hands `generate` a plain
 * lower-cased record, not a `Headers` instance.
 *
 * 日本語
 * ストリーム途中で SSE の失敗フレームが届いたときに Anthropic SDK が投げるエラー:
 * `APIError.generate(undefined, ..., sse.data, createResponseHeaders(...))`（streaming.mjs）。
 * `createResponseHeaders` は `generate` に `Headers` インスタンスではなく、キーを小文字化した素のオブジェクトを渡す。
 * 【補足】bodyRequestId（SSE 本文内の request_id）と headerRequestId（応答ヘッダーの request-id）を別々に指定でき、
 * どちらがリクエスト ID として採用されるかを検証するのに使う。
 */
function anthropicSseError(
  error: { type: string; message: string },
  bodyRequestId: string,
  headerRequestId: string,
) {
  const frame = JSON.stringify({
    type: 'error',
    error,
    request_id: bodyRequestId,
  });
  return AnthropicAPIError.generate(undefined, `SSE Error: ${frame}`, frame, {
    'request-id': headerRequestId,
  });
}

// 【補足】以下はよく使う期待値（分類結果）の定数。テストでは expectVerdict(error, 定数) のように使う。
//   UNCLASSIFIED: どれにも当てはまらない未分類
//   CLIENT_400: 400 番台のクライアントエラーで即失敗
//   NETWORK_400: 400 だが実体は通信障害（再試行可）
//   EMPTY_BODY_400: 本文が空の 400（一時的な不具合として再試行可）
//   TRANSPORT_RESET: ECONNRESET（接続リセット）による通信障害
//   PERMANENT: 恒久的なプロバイダーコード（再送しても成功しない）
//   UPSTREAM: ステータスはないがリクエスト ID 付きの上流エラー（再試行可）
//   RATE_LIMITED: レート制限（再試行可） / ABORTED: 中断（即失敗）
const UNCLASSIFIED = {
  kind: 'unknown',
  diagnosis: 'unknown',
  reason: 'unclassified',
};
const CLIENT_400 = {
  kind: 'http',
  diagnosis: 'fail-fast',
  statusCode: 400,
  reason: 'client-error',
};
const NETWORK_400 = {
  kind: 'transport',
  diagnosis: 'retryable',
  statusCode: 400,
  reason: 'network-error',
};
const EMPTY_BODY_400 = {
  kind: 'http',
  diagnosis: 'retryable',
  statusCode: 400,
  reason: 'empty-body-4xx',
};
const TRANSPORT_RESET = {
  kind: 'transport',
  diagnosis: 'retryable',
  transportCode: 'ECONNRESET',
  reason: 'transport-error',
};
const PERMANENT = { diagnosis: 'fail-fast', reason: 'permanent-provider-code' };
const UPSTREAM = {
  diagnosis: 'retryable',
  reason: 'upstream-error-without-status',
};
const RATE_LIMITED = { diagnosis: 'retryable', reason: 'rate-limit' };
const ABORTED = { kind: 'abort', diagnosis: 'fail-fast', reason: 'aborted' };

// 【補足】classifyRetryError の分類規則のテスト群。ソース側の分類優先順位は概ね
// 中断 → Qwen OAuth クォータ → 割当クォータ枯渇 → Responses API のリトライ指示 → レート制限 → 通信障害 →
// HTTP ステータス → 恒久的なプロバイダーコード → リクエスト ID 付きのステータス無しエラー → 未分類。
describe('classifyRetryError', () => {
  it('classifies HTTP 429 as retryable rate limiting', () => {
    expectHttp(429, 'Too Many Requests', 'retryable', 'rate-limit');
  });

  it('classifies the OpenAI SDK APIUserAbortError as an abort, not unknown', () => {
    // A user cancel on the auth_type=openai path must count as an abort, so
    // retries stop and no api_error is logged, instead of falling to 'unknown'.
    // auth_type=openai の経路でのユーザーによるキャンセルは、'unknown' に落ちるのではなく中断（abort）として
    // 数えられなければならない。そうすれば再試行が止まり、api_error もログに記録されない。
    const error = new APIUserAbortError({ message: 'Request was aborted.' });
    expectVerdict(error, { kind: 'abort' });
  });

  // 【補足】503（サービス一時利用不可）も、ストリーム側のリトライ（rateLimit.ts）と意味を揃えてレート制限扱いにする。
  it('classifies HTTP 503 as retryable rate limiting to match stream retry semantics', () => {
    expectHttp(503, 'Provider overloaded', 'retryable', 'rate-limit');
  });

  // 【補足】HTTP ステータスではなくプロバイダー独自コード（1302 = Z.AI GLM、1305 = IdealTalk）でもレート制限と判定する。
  it('classifies provider rate-limit codes as retryable rate limiting', () => {
    const error = new Error(
      '{"error":{"code":"1302","message":"您的账户已达到速率限制，请您控制请求频率"}}',
    );
    expectVerdict(error, {
      kind: 'provider',
      ...RATE_LIMITED,
      providerCode: '1302',
      providerMessage: '您的账户已达到速率限制，请您控制请求频率',
    });

    const body = {
      error: { code: 1305, message: 'IdealTalk rate limit' },
    };
    expectVerdict(body, {
      kind: 'provider',
      ...RATE_LIMITED,
      providerCode: '1305',
      providerMessage: 'IdealTalk rate limit',
    });
  });

  // 【補足】設定で追加したコード（extraRetryErrorCodes）も、分類コンテキスト経由でレート制限として扱われる。
  it('honors caller-provided extra rate-limit codes in diagnostics', () => {
    expectVerdict(
      { error: { code: 4999, message: 'Provider-specific throttle' } },
      {
        kind: 'provider',
        ...RATE_LIMITED,
        providerCode: '4999',
        providerMessage: 'Provider-specific throttle',
      },
      { extraRetryErrorCodes: [4999] },
    );
  });

  it('honors extra rate-limit codes on Error instances with status properties', () => {
    const error = Object.assign(new Error('Provider-specific throttle'), {
      status: 4999,
    });
    const context = {
      authType: AuthType.USE_OPENAI,
      extraRetryErrorCodes: [4999],
    };

    expectVerdict(error, { kind: 'provider', ...RATE_LIMITED }, context);
  });

  it('classifies SSE-embedded non-quota 429 errors as retryable rate limiting', () => {
    const error = new Error(
      'id:1\nevent:error\n:HTTP_STATUS/429\ndata:{"request_id":"req-1","code":"Throttling.RateLimit","message":"Rate limit exceeded"}',
    );

    expectVerdict(error, {
      kind: 'sse-provider',
      ...RATE_LIMITED,
      statusCode: 429,
      providerCode: 'Throttling.RateLimit',
      providerMessage: 'Rate limit exceeded',
      requestId: 'req-1',
    });
  });

  // 【補足】同じ SSE 埋め込みの 429 でも、コードが 'Throttling.AllocationQuota'（割当クォータ枯渇）なら
  // 待っても回復しない業務エラー（provider-business）として即失敗にする。
  it('classifies SSE-embedded allocation quota errors as provider business failures', () => {
    const error = new Error(
      'id:1\nevent:error\n:HTTP_STATUS/429\ndata:{"request_id":"req-1","code":"Throttling.AllocationQuota","message":"Allocated quota exceeded"}',
    );

    expectVerdict(error, {
      kind: 'provider-business',
      diagnosis: 'fail-fast',
      statusCode: 429,
      providerCode: 'Throttling.AllocationQuota',
      providerMessage: 'Allocated quota exceeded',
      requestId: 'req-1',
      reason: 'allocated-quota-exceeded',
    });
  });

  // 【補足】構造化されたコードがなく、文言に 'allocated quota exceeded' が含まれるだけでは即失敗にしない（誤判定防止）。
  it('does not treat allocation quota text without the structured provider code as fail-fast', () => {
    const error = new Error('previously allocated quota exceeded');
    expectVerdict(error, UNCLASSIFIED);
  });

  it('marks Qwen OAuth free-tier quota errors as fail-fast', () => {
    expectVerdict(
      {
        status: 429,
        code: 'insufficient_quota',
        message: 'Free allocated quota exceeded',
      },
      {
        kind: 'provider-business',
        diagnosis: 'fail-fast',
        statusCode: 429,
        providerCode: 'insufficient_quota',
        reason: 'qwen-oauth-free-tier-quota',
      },
      { authType: AuthType.QWEN_OAUTH },
    );
  });

  it('marks request validation errors as fail-fast', () => {
    expectVerdict(
      {
        status: 400,
        code: 'invalid_request_error',
        message: 'Invalid messages in payload',
      },
      { ...CLIENT_400, providerCode: 'invalid_request_error' },
    );
  });

  // 【補足】408（Request Timeout）と 425（Too Early）は現状 client-error（即失敗）に分類されることを固定する（pin）。
  // 意図的に変更する際にはこのテストも更新する、という「現状の仕様の記録」としてのテスト。
  it('pins 408 and 425 as current client-error fail-fast classifications', () => {
    expectHttp(408, 'Request Timeout', 'fail-fast', 'client-error');
    expectHttp(425, 'Too Early', 'fail-fast', 'client-error');
  });

  it('classifies a 4xx wrapping a low-level network failure (EOF) as retryable', () => {
    // Mirrors "400 network error for request to ...: EOF": a peer-closed
    // connection wrapped in a 4xx with no provider error body. Channel/daemon
    // paths have no manual retry, so it must auto-retry (bounded). Real SDK
    // failures are Errors, whose `message` is no provider field (unlike a
    // genuine client-error payload's).
    // "400 network error for request to ...: EOF" を再現する: 相手側に閉じられた接続が、プロバイダーのエラー本文なしの
    // 4xx に包まれたもの。チャンネル/デーモン経路には手動の再試行がないので、（回数上限付きで）自動再試行しなければならない。
    // 本物の SDK の失敗は Error インスタンスであり、その `message` はプロバイダーのフィールドではない
    // （本物のクライアントエラーのペイロードの message とは違う）。
    const err = Object.assign(
      new Error(
        'network error for request to http://11.0.0.1:8080/v1/chat/completions: Post "http://11.0.0.1:8080/v1/chat/completions": EOF',
      ),
      { status: 400 },
    );
    expectVerdict(err, NETWORK_400);
  });

  it('keeps a 4xx with provider fields fail-fast even if the message mentions EOF', () => {
    // A genuine client error carries provider fields; the network-failure
    // exception must not relabel it as retryable.
    // 本物のクライアントエラーはプロバイダーのフィールド（code 等）を持つ。通信障害用の例外規則で、それを
    // 再試行可に付け替えてはならない。
    const body = {
      status: 400,
      code: 'invalid_request_error',
      message: 'bad request EOF',
    };
    expectVerdict(body, CLIENT_400);
  });

  it('keeps a bare-EOF 4xx message fail-fast without the wrapper marker', () => {
    // Only the 'network error for request ...' wrapper qualifies; a bare EOF in
    // a gateway's permanent client error must not trigger bounded retries.
    // 対象になるのは 'network error for request ...' という包み方だけ。ゲートウェイの恒久的なクライアントエラーに
    // 単に EOF が含まれているだけでは、上限付きの再試行を起動してはならない。
    expectVerdict(
      Object.assign(new Error('unexpected EOF while parsing request body'), {
        status: 400,
      }),
      CLIENT_400,
    );
  });

  // 【補足】通信障害の目印（'network error for request to'）が cause 側のメッセージにあっても見つけられる。
  it('finds the network-failure marker in a nested cause message', () => {
    const err = Object.assign(new Error('request failed'), {
      status: 400,
      cause: new Error(
        'network error for request to http://h:8080/v1/chat/completions: EOF',
      ),
    });
    expectVerdict(err, NETWORK_400);
  });

  it('keeps a plain-object 4xx fail-fast even with the marker message', () => {
    // A non-Error payload's `message` is a provider field, i.e. a provider
    // error body — a genuine client error, not a wrapped network failure.
    // Error でないペイロードの `message` はプロバイダーのフィールド、つまりプロバイダーのエラー本文である —
    // 包まれた通信障害ではなく、本物のクライアントエラーとみなす。
    const body = {
      status: 400,
      message: 'network error for request to http://h: EOF',
    };
    expectVerdict(body, CLIENT_400);
  });

  it('keeps a request-id-bearing 4xx fail-fast even with the marker message', () => {
    // With a request id present the Error message counts as a provider field,
    // so the payload is a provider response, not a wrapped failure.
    // リクエスト ID があれば Error の message もプロバイダーのフィールドとみなすので、そのペイロードは
    // 包まれた失敗ではなくプロバイダーの応答である。
    expectVerdict(
      Object.assign(new Error('network error for request to http://h: EOF'), {
        status: 400,
        request_id: 'req-1',
      }),
      CLIENT_400,
    );
  });

  it('keeps a 4xx with a cause-nested transport code fail-fast', () => {
    // A socket code in the cause chain does not relabel a definitive 4xx;
    // only the message marker does.
    // cause チェーンにソケットのエラーコードがあっても、確定的な 4xx の分類は変えない。変えるのはメッセージの目印だけ。
    const error = Object.assign(new Error('terminated'), {
      status: 400,
      cause: socketReset(),
    });
    expectVerdict(error, CLIENT_400);
  });

  it('leaves transportCode unset on a marker-matched 4xx that also carries a code', () => {
    // The omission keeps 4xx-wrapped failures out of the transportCode-keyed
    // stream replay/continuation gates (see llm-chat.test.ts).
    // transportCode を設定しないことで、4xx に包まれた失敗が、transportCode をキーにしたストリームの
    // 再送/継続のゲートに入らないようにしている（llm-chat.test.ts を参照）。
    const err = Object.assign(
      new Error('network error for request to http://h: EOF'),
      {
        status: 400,
        cause: socketReset(),
      },
    );
    expectVerdict(err, NETWORK_400);
    expect(classifyRetryError(err).transportCode).toBeUndefined();
  });

  it('classifies a 400 with an empty provider body as retryable', () => {
    // "400 status code (no body)": the upstream answered a well-formed request
    // with a 4xx whose body the client could not read, so there is no provider
    // error body. The SDK surfaces this marker on the error itself, and it is
    // transient/spurious — re-sending the identical request succeeds on the
    // next try — so classify it retryable for the bounded auto-retry ladder.
    // "400 status code (no body)": 上流が正しい形式のリクエストに対して、クライアントが本文を読めない 4xx を返したもので、
    // プロバイダーのエラー本文が存在しない。SDK はこの目印をエラー自体に付けて表に出す。これは一時的/偶発的なもので、
    // 同じリクエストを再送すれば次で成功するので、上限付きの自動再試行の対象（retryable）に分類する。
    const err = Object.assign(new Error('400 status code (no body)'), {
      status: 400,
    });
    expectVerdict(err, EMPTY_BODY_400);
    expect(classifyRetryError(err).reason).toBe('empty-body-4xx');
    expect(classifyRetryError(err).transportCode).toBeUndefined();
  });

  it('classifies a 400 empty-body marker found in a nested cause as retryable', () => {
    // A gateway 4xx can wrap the SDK's "no body" marker one level down in its
    // cause chain; the detector walks the same depth as the network-error
    // detection, so a nested marker still classifies as retryable.
    // ゲートウェイの 4xx は、SDK の "no body" の目印を cause チェーンの 1 段下に包むことがある。検出器は通信障害の
    // 検出と同じ深さまで辿るので、入れ子になった目印でも再試行可に分類される。
    const err = Object.assign(new Error('request failed'), {
      status: 400,
      cause: new Error('400 status code (no body)'),
    });
    expectVerdict(err, EMPTY_BODY_400);
    expect(classifyRetryError(err).reason).toBe('empty-body-4xx');
  });

  it('classifies an SDK-shaped bodyless 400 with a stamped request id as retryable', () => {
    // The OpenAI SDK stamps `x-request-id` onto bodyless errors, which sets
    // `providerMessage` to the marker text itself rather than a real provider
    // body. Such an error must still retry (the gateway re-sent a well-formed
    // request into an empty body); a genuine provider code keeps it fail-fast.
    // OpenAI SDK は本文のないエラーにも `x-request-id` を刻み込むため、`providerMessage` には本物のプロバイダー本文
    // ではなく目印の文言そのものが入る。そのようなエラーでも再試行しなければならない（ゲートウェイが正しい形式の
    // リクエストに空の本文を返しただけ）。本物のプロバイダーコードがあれば即失敗のままにする。
    const withRequestId = Object.assign(
      new Error('400 status code (no body)'),
      {
        status: 400,
        requestID: 'req-stamped',
      },
    );
    expectVerdict(withRequestId, EMPTY_BODY_400);
    expect(classifyRetryError(withRequestId).reason).toBe('empty-body-4xx');

    const withRequestIdAndCode = {
      status: 400,
      code: 'invalid_request_error',
      requestID: 'req-stamped',
      message: 'bad request (no body)',
    };
    expectVerdict(withRequestIdAndCode, {
      kind: 'http',
      diagnosis: 'fail-fast',
      reason: 'client-error',
      statusCode: 400,
    });
  });

  it('keeps a 4xx with provider fields retryable-free even if it carries the no-body marker', () => {
    // A genuine client error carries provider fields; the empty-body marker is
    // only diagnostic when there is no provider code/type/message.
    // 本物のクライアントエラーはプロバイダーのフィールドを持つ。空本文の目印が判断材料になるのは、
    // プロバイダーの code/type/message が無い場合だけである。
    const body = {
      status: 400,
      code: 'invalid_request_error',
      message: 'bad request (no body)',
    };
    expectVerdict(body, CLIENT_400);
  });

  it('keeps a bare-400 empty-body message fail-fast without the marker', () => {
    // Only the "status code (no body)" marker qualifies; a bare 400 with an
    // unrelated empty message must not trigger bounded retries.
    // 対象になるのは "status code (no body)" という目印だけ。無関係な「空」を含むメッセージの素の 400 で、
    // 上限付きの再試行を起動してはならない。
    expectVerdict(
      Object.assign(new Error('empty response for request body'), {
        status: 400,
      }),
      CLIENT_400,
    );
  });

  it('does not retry a 400 empty-body marker carried as a provider error body', () => {
    // If the marker appears in a provider-level `error.message` of a genuine
    // client error, the provider fields make it fail-fast, not retryable.
    // 目印が本物のクライアントエラーのプロバイダーレベルの `error.message` に現れた場合は、プロバイダーのフィールドが
    // あるので再試行可ではなく即失敗になる。
    const body = {
      status: 400,
      error: {
        type: 'invalid_request_error',
        message: '400 status code (no body)',
      },
    };
    expectVerdict(body, CLIENT_400);
  });

  // 【補足】401/403（認証・認可エラー）は再試行しても成功しないので即失敗。529（過負荷）と 500 番台は再試行可。
  it('marks auth errors as fail-fast', () => {
    expectHttp(401, 'Unauthorized', 'fail-fast', 'auth-error');
    expectHttp(403, 'Forbidden', 'fail-fast', 'auth-error');
  });

  it('classifies 529 as retryable capacity overload', () => {
    expectHttp(529, 'Overloaded', 'retryable', 'capacity-overload');
  });

  it('preserves SSE transport when classifying 529 capacity overload', () => {
    const error = new Error(
      'id:1\nevent:error\n:HTTP_STATUS/529\ndata:{"request_id":"req-1","code":"Overloaded","message":"Provider overloaded"}',
    );

    expectVerdict(error, {
      kind: 'sse-provider',
      diagnosis: 'retryable',
      statusCode: 529,
      providerCode: 'Overloaded',
      providerMessage: 'Provider overloaded',
      requestId: 'req-1',
      reason: 'capacity-overload',
    });
  });

  it('classifies non-rate-limit 5xx errors as retryable server errors', () => {
    expectHttp(500, 'Internal error', 'retryable', 'server-error');
  });

  // 【補足】302 のようなエラーでない HTTP ステータスは 'unknown'、範囲外（700）のステータスは未分類として扱う。
  it('keeps non-error HTTP statuses and invalid status fields unknown', () => {
    expectHttp(302, 'Redirect', 'unknown', 'http-status');
    expectVerdict({ status: 700, message: 'Invalid status' }, UNCLASSIFIED);
  });

  // 【補足】ETIMEDOUT / ECONNRESET のような通信レベルのエラーコード（transport）は再試行可。
  // cause チェーンの奥にあっても見つける。
  it('classifies transport timeout errors as retryable', () => {
    const error = Object.assign(new Error('socket timed out'), {
      code: 'ETIMEDOUT',
    });

    const classification = classifyRetryError(error);

    expect(classification).toMatchObject({
      kind: 'transport',
      diagnosis: 'retryable',
      transportCode: 'ETIMEDOUT',
      reason: 'transport-error',
    });
    expect(classification).not.toHaveProperty('providerCode');
  });

  it('classifies transport codes from Error causes as retryable', () => {
    const error = new Error('request failed', {
      cause: socketReset(),
    });

    expectVerdict(error, TRANSPORT_RESET);
  });

  it('classifies SDK-wrapped transport codes nested in the cause chain', () => {
    // The OpenAI SDK's pre-header reset: APIConnectionError -> TypeError('fetch
    // failed') -> cause { code: 'ECONNRESET' }, two levels down, yet transport.
    // OpenAI SDK でヘッダー受信前に接続がリセットされた場合: APIConnectionError → TypeError('fetch failed') →
    // cause { code: 'ECONNRESET' } と 2 段下にあるが、それでも通信障害（transport）として分類する。
    const error = Object.assign(new Error('Connection error.'), {
      cause: Object.assign(new TypeError('fetch failed'), {
        cause: Object.assign(new Error('read ECONNRESET'), {
          code: 'ECONNRESET',
        }),
      }),
    });

    expectVerdict(error, TRANSPORT_RESET);
  });

  it('prefers a transport cause over an HTTP status when both are present', () => {
    // With an HTTP status over a socket-level cause, the more fundamental
    // transport cause wins and the status is reported as secondary.
    // ソケットレベルの原因の上に HTTP ステータスがある場合、より根本的な通信障害の原因を優先し、
    // ステータスは副次的な情報として報告する。
    const error = Object.assign(new Error('upstream failed'), {
      status: 500,
      cause: socketReset(),
    });

    expectVerdict(error, { ...TRANSPORT_RESET, statusCode: 500 });
  });

  it('keeps a definitive 4xx status authoritative over a transport cause', () => {
    // A 401 with a socket-level cause stays fail-fast: the server reached a
    // verdict, so a transient cause must not relabel it retryable.
    // ソケットレベルの原因を持つ 401 は即失敗のまま: サーバーは既に判定を下しているので、一時的な原因で
    // 再試行可に付け替えてはならない。【補足】500 番台は「一時的かも」なので通信障害を優先、4xx は確定的なので優先しない。
    const error = Object.assign(new Error('unauthorized'), {
      status: 401,
      cause: socketReset(),
    });

    expectVerdict(error, {
      kind: 'http',
      diagnosis: 'fail-fast',
      statusCode: 401,
      reason: 'auth-error',
    });
  });

  it('classifies allocated-quota errors from direct properties as fail-fast', () => {
    const body = {
      status: 429,
      code: 'Throttling.AllocationQuota',
      message: 'Allocated quota exceeded',
    };
    expectVerdict(body, {
      kind: 'provider-business',
      diagnosis: 'fail-fast',
      reason: 'allocated-quota-exceeded',
      statusCode: 429,
      providerCode: 'Throttling.AllocationQuota',
    });
  });

  it('does not echo a numeric HTTP-status code as providerCode', () => {
    // `{ status: 429, code: 429 }` is just the HTTP status repeated; it must not
    // surface as a provider-specific code.
    // `{ status: 429, code: 429 }` は HTTP ステータスを繰り返しているだけなので、プロバイダー固有のコードとして
    // 表に出してはならない。
    const classification = classifyRetryError({
      status: 429,
      code: 429,
      message: 'Too Many Requests',
    });

    expect(classification.statusCode).toBe(429);
    expect(classification).not.toHaveProperty('providerCode');
  });

  // 【補足】'ERR_BAD_REQUEST' のような一般的な SDK のエラーコードは、通信障害コードの許可リストに含まれないので
  // 再試行対象にせず未分類とする。
  it('does not treat generic SDK error codes as transport retry errors', () => {
    const classification = classifyRetryError(
      Object.assign(new Error('invalid request'), {
        code: 'ERR_BAD_REQUEST',
      }),
    );

    expect(classification).toMatchObject(UNCLASSIFIED);
    expect(classification).not.toHaveProperty('providerCode');
    expect(classification).not.toHaveProperty('providerMessage');
  });

  // 【補足】Error に直接付いた code / request_id からプロバイダー情報を抽出する。リクエスト ID があるので
  // 「ステータスのない上流エラー（UPSTREAM）」として再試行可になる。
  it('extracts provider fields from Error instances with direct SDK properties', () => {
    const error = Object.assign(new Error('Provider-specific throttle'), {
      code: 'Throttling.Custom',
      request_id: 'req-direct-error',
    });

    expectVerdict(error, {
      kind: 'provider',
      ...UPSTREAM,
      providerCode: 'Throttling.Custom',
      providerMessage: 'Provider-specific throttle',
      requestId: 'req-direct-error',
    });
  });

  it('classifies a mid-stream upstream error with no HTTP status as retryable', () => {
    // A gateway pushing `{"error": {...}}` into an already-200 SSE stream
    // reaches us as `new APIError(undefined, data.error, undefined,
    // response.headers)`: no status, the body's code/message, and the
    // `x-request-id` as `requestID`. Seen in the wild as KeyError / "'id'",
    // which fell through to 'unknown' and killed the turn on the first attempt.
    // ゲートウェイが既に 200 で始まった SSE ストリームに `{"error": {...}}` を流し込むと、
    // `new APIError(undefined, data.error, undefined, response.headers)` として届く: ステータスはなく、
    // 本文の code/message と、`requestID` としての `x-request-id` を持つ。実環境で KeyError / "'id'" として観測され、
    // 'unknown' に落ちて最初の試行でそのターンが失敗していた。
    const error = Object.assign(new Error("'id'"), {
      code: 'KeyError',
      requestID: 'cd7f37f3-d38a-9dec-804f-f70dda5650eb',
    });

    const classification = classifyRetryError(error);
    expect(classification).toMatchObject({
      kind: 'provider',
      ...UPSTREAM,
      providerCode: 'KeyError',
      providerMessage: "'id'",
      requestId: 'cd7f37f3-d38a-9dec-804f-f70dda5650eb',
    });
    expect(classification).not.toHaveProperty('statusCode');
  });

  it('classifies the SDK error a mid-stream gateway frame actually produces', () => {
    // The case above hand-builds the shape, so an SDK bump renaming `requestID`
    // would bring the incident back with the suite green. This oracle drives
    // the real constructor the SDK throws from its SSE iterator, real headers.
    // 上のケースは形を手作りしているので、SDK の更新で `requestID` が改名されると、テストは緑のまま障害が再発しうる。
    // この基準テスト（oracle）は、SDK が SSE の反復処理から投げる本物のコンストラクタと本物のヘッダーを使う。
    const error = new APIError(
      undefined,
      { code: 'KeyError', message: "'id'" },
      undefined,
      new Headers({ 'x-request-id': 'cd7f37f3-d38a-9dec-804f-f70dda5650eb' }),
    );

    expectVerdict(error, {
      kind: 'provider',
      ...UPSTREAM,
      providerCode: 'KeyError',
      requestId: 'cd7f37f3-d38a-9dec-804f-f70dda5650eb',
    });
    expect(isRetryableUpstreamError(error)).toBe(true);

    // Present-but-empty header: `Headers.get` returns '' (not null), and an id
    // the provider never set must not open the gate.
    // ヘッダーは存在するが空の場合: `Headers.get` は（null ではなく）'' を返す。プロバイダーが実際には設定していない
    // ID で、再試行のゲートを開けてはならない。
    const untraced = new APIError(
      undefined,
      { code: 'KeyError', message: "'id'" },
      undefined,
      new Headers({ 'x-request-id': '' }),
    );
    expect(untraced.requestID).toBe('');
    expectVerdict(untraced, UNCLASSIFIED);
    expect(isRetryableUpstreamError(untraced)).toBe(false);
  });

  it('classifies the error an Anthropic mid-stream frame actually produces', () => {
    // `generate` (see `anthropicSseError`) short-circuits on the missing status
    // into an `APIConnectionError` *without* headers: the header `request-id`
    // never reaches `request_id`, so unlike OpenAI's a native frame cannot open
    // the status-less gate. A gateway's own id in the frame body (what an
    // Anthropic-compatible `baseUrl` route sees) still can and survives, as
    // `generate` keeps the raw frame as the message.
    // `generate`（`anthropicSseError` を参照）はステータスがないと、ヘッダー*なし*の `APIConnectionError` を
    // 即座に返す: ヘッダーの `request-id` は `request_id` に届かないので、OpenAI と違い、Anthropic 純正のフレームでは
    // ステータス無しのゲートを開けられない。ただし、フレーム本文にあるゲートウェイ自身の ID（Anthropic 互換の
    // `baseUrl` 経由で見えるもの）は、`generate` が生のフレームをメッセージとして残すので、生き残ってゲートを開けられる。
    const error = anthropicSseError(
      { type: 'api_error', message: 'Internal server error' },
      'gw-trace-1',
      'header-trace-1',
    );

    expect(error.request_id).toBeUndefined();
    expectVerdict(error, {
      kind: 'provider',
      ...UPSTREAM,
      requestId: 'gw-trace-1',
    });
    expect(isRetryableUpstreamError(error)).toBe(true);

    // Nor can that channel smuggle a permanent rejection into a retry: the
    // payload reader folds Anthropic's `type` (`invalid_request_error`) into the
    // provider code, and the permanence guard runs before the request-id branch.
    // かといって、その経路で恒久的な拒否を再試行に紛れ込ませることもできない: ペイロードの読み取り処理は Anthropic の
    // `type`（`invalid_request_error`）をプロバイダーコードに畳み込み、恒久エラーのガードはリクエスト ID の分岐より先に動く。
    const permanent = anthropicSseError(
      {
        type: 'invalid_request_error',
        message: 'max_tokens: field required',
      },
      'gw-trace-2',
      'header-trace-2',
    );

    expectVerdict(permanent, PERMANENT);
    expect(isRetryableUpstreamError(permanent)).toBe(false);

    // The credential member (401 when a status survives) must keep its verdict
    // relayed status-less, or a dead key costs the whole ladder to surface.
    // 認証情報系（ステータスが残っていれば 401 になるもの）は、ステータス無しで中継されても判定（即失敗）を保たなければ
    // ならない。さもないと、無効な API キーであることが分かるまでに再試行の全段階を費やしてしまう。
    const unauthenticated = anthropicSseError(
      { type: 'authentication_error', message: 'invalid x-api-key' },
      'gw-trace-3',
      'header-trace-3',
    );

    expectVerdict(unauthenticated, PERMANENT);
    expect(isRetryableUpstreamError(unauthenticated)).toBe(false);
  });

  it('classifies a status-less provider body embedded in the message as retryable', () => {
    // The provider's JSON body pasted into the message, not on SDK properties.
    // No `:HTTP_STATUS/` marker, so the body's request id is the only evidence
    // the provider traced it. Raw SSE framing in the message earns
    // `sse-provider`; the SDK strips it, so the case above is plain `provider`.
    // プロバイダーの JSON 本文が SDK のプロパティではなくメッセージに貼り付けられている。`:HTTP_STATUS/` の目印がないので、
    // 本文のリクエスト ID だけがプロバイダーが処理を追跡した証拠になる。メッセージに生の SSE フレームがあれば
    // `sse-provider` になる。SDK はそれを取り除くので、上のケースは素の `provider` になる。
    const error = new Error(
      'id:1\nevent:error\ndata:{"request_id":"req-stream","code":"KeyError","message":"upstream failed"}',
    );

    expectVerdict(error, {
      kind: 'sse-provider',
      ...UPSTREAM,
      requestId: 'req-stream',
    });
  });

  it('fails fast on a permanent provider code scraped from the message', () => {
    // The permanence guard reads the merged providerCode (`details.providerCode
    // ?? providerFields.providerCode`). With no `.code` property this code
    // reaches it only via the message JSON, the scraped half; an object-only
    // merge flips it to retryable. Others read that half too (rate-limit
    // diagnostics, the nested-`.error` sibling); this pins a permanent code.
    // The case above never reads it: its request id has its own reader, so
    // KeyError stays unlisted and retryable either way.
    // 恒久エラーのガードは、マージされた providerCode（`details.providerCode ?? providerFields.providerCode`）を読む。
    // `.code` プロパティがないので、このコードはメッセージ内の JSON（文字列から抜き出した側）経由でしか届かない。
    // オブジェクトのプロパティだけをマージする実装だと、これが再試行可に反転してしまう。抜き出した側は他でも読まれる
    // （レート制限の診断、入れ子の `.error` を扱う兄弟ケース）が、このテストは恒久コードを固定するもの。
    // 上のケースはそれを読まない: リクエスト ID には専用の読み取り処理があるので、KeyError はどちらにしても
    // 一覧に載らず再試行可のままになる。
    // 【補足】'data_inspection_failed' はコンテンツ審査で弾かれたことを示すコードで、再送しても通らない。
    const error = new Error(
      'id:1\nevent:error\ndata:{"request_id":"req-stream","code":"data_inspection_failed","message":"Output data may contain inappropriate content."}',
    );

    expectVerdict(error, {
      kind: 'sse-provider',
      ...PERMANENT,
      providerCode: 'data_inspection_failed',
      requestId: 'req-stream',
    });
    expect(isRetryableUpstreamError(error)).toBe(false);
  });

  it('fails fast on a permanent provider code nested under .error', () => {
    // `getProviderErrorPayload`'s isApiError fallback reads `.error.code` when
    // no JSON survives in the message: a second shape reaching the permanence
    // guard only via the scraped half of the providerCode merge.
    // `getProviderErrorPayload` の isApiError によるフォールバックは、メッセージに JSON が残っていない場合に
    // `.error.code` を読む: これは providerCode のマージのうち「抜き出した側」経由でしか恒久エラーのガードに
    // 届かない、2 つ目の形である。
    const error = Object.assign(new Error('moderation rejection'), {
      error: {
        code: 'data_inspection_failed',
        message: 'Output data may contain inappropriate content.',
      },
      requestID: 'req-nested',
    });

    expectVerdict(error, {
      kind: 'provider',
      ...PERMANENT,
      providerCode: 'data_inspection_failed',
      requestId: 'req-nested',
    });
    expect(isRetryableUpstreamError(error)).toBe(false);
  });

  it('fails fast on a permanent provider code even when the request is traced', () => {
    // A request id decides upstream vs. local, not transient vs. permanent.
    // Moderation, credential/billing and malformed-request rejections arrive
    // after a streaming 200 with no status to fail fast on, and would otherwise
    // walk the whole production ladder for a verdict that cannot change.
    // リクエスト ID が決めるのは「上流かローカルか」であって、「一時的か恒久的か」ではない。
    // コンテンツ審査・認証情報/課金・不正な形式のリクエストによる拒否は、ストリーミングの 200 の後に
    // 即失敗の判断に使えるステータスなしで届くので、このリストがないと、変わりようのない判定のために
    // 本番の再試行段階をすべて辿ってしまう。
    // 【補足】以下のコードはすべて「同じリクエストを再送しても結果が変わらない」恒久的な拒否の一覧。
    const codes = [
      'content_filter',
      'data_inspection_failed',
      // The same rejection the pipeline re-throws out of the provider's body.
      // パイプラインがプロバイダーの本文から取り出して再スローする、同じ拒否。
      'DataInspectionFailed',
      // DashScope spells output moderation with a prefix.
      // DashScope は出力側のコンテンツ審査を接頭辞付きで表記する。
      'ResponseDataInspectionFailed',
      'InvalidApiKey',
      'Arrearage',
      // Billing exhaustion that neither quota fast-fail intercepts: one needs a
      // 429 status plus the free-tier wording, the other a reset time.
      // どちらのクォータ即失敗判定にも捕まらない課金枠の枯渇: 一方（Qwen OAuth 無料枠）は 429 ステータスと
      // 無料枠の文言が、もう一方（リセット時刻付きの枯渇）はリセット時刻が必要なため。
      'insufficient_quota',
      'Model.AccessDenied',
      'invalid_request_error',
      'InvalidParameter',
      // OpenAI's `.type` spelling for a malformed request.
      // 不正な形式のリクエストを表す、OpenAI の `.type` 側の表記。
      'invalid_parameter_error',
      // The rest of the pinned Anthropic `ErrorObject` union, fixed on arrival
      // (credentials, entitlement, nonexistent model, billing): relayed into a
      // 200 stream with an id, no status, they'd walk the request-id ladder.
      // 固定した Anthropic の `ErrorObject` ユニオンの残りのうち、届いた時点で結果が確定しているもの
      // （認証情報、利用権限、存在しないモデル、課金）: ID 付き・ステータスなしで 200 のストリームに中継されると、
      // リクエスト ID による再試行段階を辿ってしまう。
      'authentication_error',
      'permission_error',
      'not_found_error',
      'billing_error',
      // Both recoverable by compaction, never by re-sending the identical
      // payload (the reason `context_length_exceeded` was already listed).
      // どちらも会話履歴の圧縮（compaction）でなら回復できるが、同一のペイロードを再送しても決して回復しない
      // （`context_length_exceeded` が既にリストに入っていたのもこの理由）。
      'request_too_large',
      'context_length_exceeded',
    ];

    for (const code of codes) {
      expectVerdict(
        { code, requestID: 'req-1' },
        { ...PERMANENT, providerCode: code },
      );
    }
  });

  it('fails fast on a permanent provider type when the body carries no code', () => {
    // The canonical OpenAI malformed-request body has `invalid_request_error`
    // on `.type` and `code: null`: permanence read off `code` alone never fires
    // and the request id would open the retry gate on a hopeless rejection.
    // OpenAI の典型的な不正リクエストの本文は `.type` に `invalid_request_error` を持ち、`code: null` である:
    // `code` だけを見て恒久エラーを判定すると決して発動せず、望みのない拒否に対してリクエスト ID が再試行のゲートを
    // 開けてしまう。
    const body = {
      type: 'invalid_request_error',
      code: null,
      requestID: 'req-1',
    };
    expectVerdict(body, PERMANENT);
  });

  it('fails fast on a permanent provider type when the body also carries a code', () => {
    // R16-1. The message-embedded route scrapes the body, and
    // `getRateLimitErrorDetails` collapsed its `code` and `type` into one
    // `providerCode` (`String(payload.code ?? payload.type)`), dropping a
    // permanent `type` beside a surviving `code`; the object route never had
    // the hole (`getProviderFields` reads `.type` separately). Moderation is
    // why the list exists: `type: 'content_filter'` beside a gateway's `code`
    // is still a rejection re-sending the identical request cannot change.
    // R16-1（レビュー指摘）。メッセージ埋め込みの経路は本文を抜き出すが、`getRateLimitErrorDetails` はその `code` と
    // `type` を 1 つの `providerCode`（`String(payload.code ?? payload.type)`）にまとめていたため、`code` が残っていると
    // その横にある恒久的な `type` が落ちてしまっていた。オブジェクト経路にはこの穴はなかった（`getProviderFields` は
    // `.type` を別に読む）。このリストがあるのはコンテンツ審査のためである: ゲートウェイの `code` の横にある
    // `type: 'content_filter'` も、同じリクエストを再送しても変わらない拒否である。
    // 【補足】この修正のため、rateLimit.ts の診断情報に providerType フィールドが追加された（rateLimit.test.ts 参照）。
    const moderation = new Error(
      'event:error\ndata:{"error":{"message":"blocked","type":"content_filter","code":"moderation_blocked"},"request_id":"req-1"}',
    );
    expectVerdict(moderation, PERMANENT);
    expect(isRetryableUpstreamError(moderation)).toBe(false);

    // The same collapse on OpenAI's malformed-request shape, which carries both
    // fields: `.type` names the permanent class, `.code` the specific field.
    // OpenAI の不正リクエストの形でも同じまとめ込みが起きる。この形は両方のフィールドを持ち、`.type` が恒久的な分類、
    // `.code` が具体的な問題のフィールドを表す。
    const malformed = new Error(
      'event:error\ndata:{"error":{"type":"invalid_request_error","code":"missing_required_field","message":"x is required"},"request_id":"req-2"}',
    );
    expectVerdict(malformed, PERMANENT);
    expect(isRetryableUpstreamError(malformed)).toBe(false);

    // The other end: reading the scraped `type` must not make every body-named
    // class permanent; a transient one keeps the request-id branch's verdict.
    // 反対側の確認: 抜き出した `type` を読むことで、本文に書かれたあらゆる分類を恒久扱いにしてはならない。
    // 一時的なもの（api_error）は、リクエスト ID の分岐による判定（再試行可）を保つ。
    const transient = new Error(
      'event:error\ndata:{"error":{"message":"upstream died","type":"api_error","code":"upstream_500"},"request_id":"req-3"}',
    );
    expectVerdict(transient, UPSTREAM);
    expect(isRetryableUpstreamError(transient)).toBe(true);
  });

  it('fails fast on a permanent provider type from the real SDK error', () => {
    // The case above assumes the SDK output; driving the real constructor, an
    // SDK bump that stops mapping the body's `type` onto the instance reds
    // this (the `.type` sibling of the requestID oracle above).
    // 上のケースは SDK の出力を仮定している。本物のコンストラクタを使うこのテストなら、本文の `type` をインスタンスに
    // 写さなくなるような SDK の更新があれば失敗（赤）になる（上の requestID の基準テストの `.type` 版）。
    const error = new APIError(
      undefined,
      { type: 'invalid_request_error', code: null, message: 'x is required' },
      undefined,
      new Headers({ 'x-request-id': 'req-1' }),
    );

    expectVerdict(error, PERMANENT);
    expect(isRetryableUpstreamError(error)).toBe(false);
  });

  it('does not treat every provider type as permanent', () => {
    // `.type` also carries transient values; the anchored list keeps these
    // server-side faults retryable: the transient members of the pinned
    // Anthropic `ErrorObject` union plus OpenAI's `server_error`. A broad
    // `.*_error` alternative would make `timeout_error` fail-fast.
    // `.type` には一時的な値も入る。完全一致のリストにしているので、これらのサーバー側の障害は再試行可のままになる:
    // 固定した Anthropic の `ErrorObject` ユニオンのうち一時的なものと、OpenAI の `server_error`。
    // `.*_error` のような広い正規表現にすると、`timeout_error` まで即失敗になってしまう。
    for (const type of ['api_error', 'timeout_error', 'server_error']) {
      expectVerdict({ type, requestID: 'req-1' }, UPSTREAM);
    }
    // The throttles keep their own arm, which owns the Retry-After-aware delay.
    // スロットリング系は専用の分岐（レート制限）で扱い、そちらが Retry-After を考慮した待ち時間を担当する。
    for (const type of ['rate_limit_error', 'overloaded_error']) {
      expectVerdict({ type, requestID: 'req-1' }, RATE_LIMITED);
    }
  });

  it('keeps an unrecognised upstream code retryable', () => {
    // The point of the branch: the next gateway bug should not have to be
    // taught to the classifier before it stops killing turns.
    // この分岐の狙い: 次に現れるゲートウェイのバグを、分類器にいちいち教え込まなくても、ターンが失敗しないようにすること。
    // 【補足】つまり未知のコードは「恒久リストにない限り、リクエスト ID があれば再試行可」という許可寄りの既定にしている。
    expectVerdict({ code: 'KeyError', requestID: 'req-1' }, UPSTREAM);
  });

  it('treats an empty request id as no request id', () => {
    // `headers.get('x-request-id')` yields '' for a present-but-empty header
    // (legal HTTP; proxies send it when upstream set none). An error the
    // provider never traced must not open the retry gate.
    // ヘッダーが存在するが空の場合、`headers.get('x-request-id')` は '' を返す（HTTP として正当で、上流が何も設定
    // しなかったときにプロキシが送ってくる）。プロバイダーが追跡していないエラーで再試行のゲートを開けてはならない。
    expectVerdict({ code: 'KeyError', requestID: '' }, UNCLASSIFIED);
  });

  it('treats an empty request id scraped from the message as no request id', () => {
    // Same rule on the other reader: the rate-limit details scrape the body and
    // keep an empty id, so the merge must fall through it, not coalesce onto it.
    // もう一方の読み取り処理でも同じ規則: レート制限の詳細は本文を抜き出し、空の ID も保持するので、
    // マージ時には空の ID を採用せず、素通りしなければならない。
    // 【補足】`a ?? b` は a が null/undefined のときだけ b を使うので、'' は採用されてしまう。その落とし穴への対策。
    const error = new Error(
      'id:1\nevent:error\ndata:{"request_id":"","code":"KeyError","message":"upstream failed"}',
    );

    expectVerdict(error, UNCLASSIFIED);
  });

  it('keeps permanent local failures without a request id unclassified', () => {
    // A string `code` alone must not open the status-less retry gate — these
    // are permanent, and retrying them burns the whole ladder for nothing.
    // 文字列の `code` だけでは、ステータス無しの再試行ゲートを開けてはならない — これらは恒久的な失敗であり、
    // 再試行しても再試行段階を無駄に使い切るだけである。
    const errors = [
      Object.assign(new Error('No API key configured'), {
        code: 'MISSING_API_KEY',
      }),
      Object.assign(new Error('Invalid MCP server configuration'), {
        code: 'invalid_config',
      }),
      // MCP protocol errors carry a numeric JSON-RPC code.
      // MCP プロトコルのエラーは数値の JSON-RPC コード（-32603 = Internal error）を持つ。
      Object.assign(new Error('Internal error'), { code: -32603 }),
    ];

    for (const error of errors) {
      expectVerdict(error, UNCLASSIFIED);
    }
  });

  it('keeps a definitive HTTP status authoritative over a request id', () => {
    // A traced 4xx is still a permanent client error: the status block runs
    // before the status-less branches, so it cannot become retryable.
    // リクエスト ID 付きの 4xx でも恒久的なクライアントエラーのまま: ステータスによる判定はステータス無しの分岐より
    // 先に実行されるので、再試行可になることはない。
    const body = {
      status: 400,
      code: 'invalid_request_error',
      request_id: 'req-400',
      message: 'malformed tool call',
    };
    expectVerdict(body, CLIENT_400);
  });

  it('keeps a provider-traced socket cut transport-classified over a request id', () => {
    // The transport branch runs first, and that order is load-bearing:
    // isRetryableStreamTransportError admits mid-stream replay only on `kind
    // === 'transport'` plus an allow-listed code, so relabelling a traced
    // socket cut as provider would silently disable replay, continuation
    // recovery and Anthropic's deferred tool-call release, suite still green.
    // `transportCode` is asserted as that predicate reads it; no request id,
    // as the transport return deliberately omits the provider fields.
    // 通信障害の分岐が最初に実行され、その順序には重要な意味がある: isRetryableStreamTransportError は、
    // `kind === 'transport'` かつ許可リストにあるコードの場合にだけストリーム途中からの再送を認める。そのため、
    // リクエスト ID 付きのソケット切断を provider に付け替えると、再送・継続による回復・Anthropic のツール呼び出しの
    // 遅延解放が、テストは緑のまま黙って無効化されてしまう。
    // `transportCode` はその判定関数が読むとおりに検証する。リクエスト ID は検証しない。通信障害として返す結果では、
    // プロバイダーのフィールドを意図的に省いているため。
    const error = Object.assign(new Error('upstream failed'), {
      requestID: 'req-1',
      cause: socketReset(),
    });

    expectVerdict(error, TRANSPORT_RESET);
  });

  // 【補足】data 行が JSON として解析できない SSE フレームの場合、生の文字列を providerMessage に入れない
  // （上流の任意文字列をそのままログ等に流さないため）。
  it('does not copy unparsed SSE frames into providerMessage', () => {
    const classification = classifyRetryError(
      new Error('id:1\nevent:error\n:HTTP_STATUS/429\ndata:not-json'),
    );

    expect(classification).toMatchObject({
      kind: 'sse-provider',
      ...RATE_LIMITED,
      statusCode: 429,
    });
    expect(classification).not.toHaveProperty('providerMessage');
  });

  it('marks abort errors as fail-fast', () => {
    const error = Object.assign(new Error('The operation was aborted'), {
      name: 'AbortError',
    });

    expectVerdict(error, ABORTED);
  });

  // 【補足】axios の CanceledError（name='CanceledError', code='ECONNABORTED'）も中断として扱う。
  // ECONNABORTED を通信障害と誤認して再試行すると、ユーザーのキャンセルが効かなくなる。
  it('marks axios-style canceled errors as fail-fast aborts', () => {
    const error = Object.assign(new Error('canceled'), {
      name: 'CanceledError',
      code: 'ECONNABORTED',
    });

    expectVerdict(error, ABORTED);
  });
});

// 【補足】isFallbackEligible: 同一モデルでの再試行を使い切った後に、別モデルへ切り替える（フォールバック）対象か。
// 対象は容量不足を示す 429 / 503 / 529 だけで、500 / 502 やクライアントエラー、通信障害、割当クォータ枯渇、
// ステータスのない上流エラーは対象外（別モデルに切り替えても解決する根拠がないため）。
// 呼び出し元は core/llm-chat.ts。
describe('isFallbackEligible', () => {
  it.each([
    [429, 'Too Many Requests', true],
    [503, 'Service Unavailable', true],
    [529, 'Overloaded', true],
    [400, 'Bad Request', false],
    [401, 'Unauthorized', false],
    [403, 'Forbidden', false],
    [500, 'Internal Server Error', false],
    [502, 'Bad Gateway', false],
  ])('classifies HTTP %s fallback eligibility', (status, message, expected) => {
    expect(isFallbackEligible(classifyRetryError({ status, message }))).toBe(
      expected,
    );
  });

  it('returns true for SSE-embedded 429/529 capacity errors', () => {
    for (const status of [429, 529]) {
      const error = new Error(
        `id:1\nevent:error\n:HTTP_STATUS/${status}\ndata:{"request_id":"req-1","code":"Overloaded","message":"Provider overloaded"}`,
      );
      expect(isFallbackEligible(classifyRetryError(error))).toBe(true);
    }
  });

  it('returns false for fail-fast and transport errors', () => {
    const quotaError = {
      status: 429,
      code: 'Throttling.AllocationQuota',
      message: 'Quota exceeded',
    };
    expect(isFallbackEligible(classifyRetryError(quotaError))).toBe(false);

    expect(
      isFallbackEligible({
        kind: 'transport',
        diagnosis: 'retryable',
        reason: 'transport-error',
        statusCode: 503,
        transportCode: 'ECONNRESET',
      }),
    ).toBe(false);
  });

  it('returns false for a status-less upstream error', () => {
    // "Retryable, yet not fallback-eligible": no HTTP status means no capacity
    // signal, so retries stay on the primary model. The classification is
    // asserted too, as `false` alone cannot discriminate: a status-less error
    // classified `unknown` is not fallback-eligible either.
    // 「再試行可だがフォールバック対象ではない」: HTTP ステータスがないので容量不足のシグナルもなく、再試行は
    // 主モデルのまま行う。分類結果そのものも検証する。`false` だけでは区別がつかないため
    // （`unknown` に分類されたステータス無しのエラーも、やはりフォールバック対象ではない）。
    const classification = classifyRetryError({
      code: 'KeyError',
      requestID: 'req-stream',
    });

    expect(classification).toMatchObject({ kind: 'provider', ...UPSTREAM });
    expect(classification.statusCode).toBeUndefined();
    expect(isFallbackEligible(classification)).toBe(false);
  });
});

// 【補足】toRetryDiagnostics: 分類結果のうち、ユーザー画面や CI ログに表示しても安全なフィールドだけを残す。
// providerCode / providerMessage / requestId は上流から来る任意の文字列（ユーザーの入力内容や秘密情報を含み得る）
// なので必ず落とす。kind / reason / transportCode は既知の値の許可リスト、statusCode は 100〜599 の整数のときだけ残し、
// それ以外は 'unknown' / 'unclassified' に置き換えるか削除する。改行を含む値でログを偽装される（ログ注入）のを防ぐため。
describe('toRetryDiagnostics', () => {
  it('keeps only the allowlisted scalar fields', () => {
    expect(
      toRetryDiagnostics({
        kind: 'http',
        diagnosis: 'retryable',
        reason: 'server-error',
        statusCode: 503,
        providerCode: 'arbitrary-upstream-code',
        providerMessage: 'provider text with user content',
        requestId: 'req-123',
      }),
    ).toEqual({
      kind: 'http',
      reason: 'server-error',
      statusCode: 503,
    });
  });

  it('omits optional fields instead of printing undefined', () => {
    expect(
      toRetryDiagnostics({
        kind: 'transport',
        diagnosis: 'retryable',
        reason: 'transport-error',
      }),
    ).toEqual({ kind: 'transport', reason: 'transport-error' });
  });

  it('carries a vetted transport code and status code when present', () => {
    expect(
      toRetryDiagnostics(
        classifyRetryError(
          Object.assign(new TypeError('terminated'), {
            cause: Object.assign(new Error('other side closed'), {
              code: 'UND_ERR_SOCKET',
            }),
          }),
        ),
      ),
    ).toEqual({
      kind: 'transport',
      reason: 'transport-error',
      transportCode: 'UND_ERR_SOCKET',
    });
  });

  // 【補足】改行を含んで偽のログ行（FAKE_UPSTREAM_TOKEN=...）を差し込もうとする reason は、許可リストにないので
  // 'unclassified' に置き換えられ、出力に元の文字列が一切残らないことを確認する。
  it('degrades an interpolated or provider-controlled reason to unclassified', () => {
    const maliciousReason = 'transport-error\nFAKE_UPSTREAM_TOKEN=sentinel';
    expect(RETRY_DIAGNOSTIC_REASONS.has(maliciousReason)).toBe(false);
    const result = toRetryDiagnostics({
      kind: 'transport',
      diagnosis: 'retryable',
      reason: maliciousReason,
    });
    expect(result.reason).toBe('unclassified');
    expect(JSON.stringify(result)).not.toContain('FAKE_UPSTREAM_TOKEN');
  });

  it('drops an unvetted transportCode instead of printing it', () => {
    const result = toRetryDiagnostics({
      kind: 'transport',
      diagnosis: 'retryable',
      reason: 'transport-error',
      transportCode: 'ECONNRESET\nFAKE_UPSTREAM_TOKEN=sentinel',
    });
    expect(result.transportCode).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain('FAKE_UPSTREAM_TOKEN');
  });

  it('drops status codes that are not real HTTP statuses', () => {
    for (const statusCode of [0, 42, 99, 999, 12.5, Number.NaN]) {
      const result = toRetryDiagnostics({
        kind: 'http',
        diagnosis: 'retryable',
        reason: 'http-status',
        statusCode,
      });
      expect(result.statusCode).toBeUndefined();
    }
  });

  it('degrades an unrecognized kind without leaking it', () => {
    expect(
      toRetryDiagnostics({
        kind: 'FAKE_UPSTREAM_KIND' as never,
        diagnosis: 'retryable',
        reason: 'transport-error',
      }).kind,
    ).toBe('unknown');
  });

  it('carries the registered empty-body-4xx reason through diagnostics', () => {
    expect(RETRY_DIAGNOSTIC_REASONS.has('empty-body-4xx')).toBe(true);
    expect(
      toRetryDiagnostics({
        kind: 'http',
        diagnosis: 'retryable',
        reason: 'empty-body-4xx',
        statusCode: 400,
      }).reason,
    ).toBe('empty-body-4xx');
  });
});
