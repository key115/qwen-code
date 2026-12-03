/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import Anthropic from '@anthropic-ai/sdk';
import {
  getRateLimitErrorDetails,
  getRateLimitRetryDelayMs,
  isRateLimitError,
} from './rateLimit.js';
import type { StructuredError } from '../core/turn.js';
import type { HttpError } from './retry.js';

// 【補足】このファイルの役割: rateLimit.ts の単体テスト。対象は 3 つの関数:
//   - isRateLimitError: エラーが「待てば回復するレート制限/過負荷」か判定する（リトライ可否の根拠）
//   - getRateLimitErrorDetails: ログ・診断用にステータス/プロバイダーコード/リクエスト ID などを抽出する
//   - getRateLimitRetryDelayMs: 次のリトライまでの待ち時間（指数バックオフ + Retry-After ヘッダー）を計算する
// 本番では core/llm-chat.ts のストリーム側リトライ、utils/retryErrorClassification.ts のエラー分類から呼ばれる。
// LLM プロバイダーごとにエラーの形（HTTP ステータス、JSON 本文、SSE の error イベント、独自コード 1302/1305 など）が
// バラバラなので、実際に観測された形状を 1 つずつテストケースとして固定している。

// 【補足】レート制限と判定される入力経路の網羅。組み込みのレート制限コードは 429 / 503 / 1302（Z.AI GLM）/
// 1305（DashScope/IdealTalk）。コードは JSON 文字列内・ApiError オブジェクト・.status プロパティの
// いずれからでも取り出せる。extraCodes 引数で呼び出し側（設定）が独自コードを追加できる。
// 【注意: 実装との差異】it 名に「return null」とあるが、現在の戻り値は boolean（false）。
// 以前は null/情報オブジェクトを返す API だった名残【推測】。
describe('isRateLimitError — detection paths', () => {
  it('should detect rate-limit from ApiError.error.code in JSON message', () => {
    const info = isRateLimitError(
      new Error(
        '{"error":{"code":"429","message":"Throttling: TPM(10680324/10000000)"}}',
      ),
    );
    expect(info).toBe(true);
  });

  it('should detect rate-limit from direct ApiError object', () => {
    const info = isRateLimitError({
      error: { code: 429, message: 'Rate limit exceeded' },
    });
    expect(info).toBe(true);
  });

  it('should detect GLM 1302 code from ApiError', () => {
    const info = isRateLimitError({
      error: { code: 1302, message: '您的账户已达到速率限制' },
    });
    expect(info).toBe(true);
  });

  it('should detect 1305 code from ApiError (issue #1918)', () => {
    const info = isRateLimitError({
      error: { code: 1305, message: 'IdealTalk rate limit' },
    });
    expect(info).toBe(true);
  });

  it('should detect rate-limit from StructuredError.status', () => {
    const error: StructuredError = { message: 'Rate limited', status: 429 };
    const info = isRateLimitError(error);
    expect(info).toBe(true);
  });

  it('should detect rate-limit from HttpError.status', () => {
    const error: HttpError = new Error('Too Many Requests');
    error.status = 429;
    const info = isRateLimitError(error);
    expect(info).toBe(true);
  });

  it('should return null for non-rate-limit codes', () => {
    expect(
      isRateLimitError({ error: { code: 400, message: 'Bad Request' } }),
    ).toBe(false);
  });

  it('should detect custom error code passed via extraCodes', () => {
    expect(
      isRateLimitError(
        { error: { code: 9999, message: 'Custom rate limit' } },
        [9999],
      ),
    ).toBe(true);
  });

  it('should not detect custom code when extraCodes is not provided', () => {
    expect(
      isRateLimitError({ error: { code: 9999, message: 'Custom rate limit' } }),
    ).toBe(false);
  });

  it('should return null for invalid inputs', () => {
    expect(isRateLimitError(null)).toBe(false);
    expect(isRateLimitError(undefined)).toBe(false);
    expect(isRateLimitError('500')).toBe(false);
  });
});

// 【補足】数値ステータスを持たないエラー（主に Anthropic SDK のストリーミング中の SSE error イベント）の判定。
// HTTP 200 でストリームが始まった後にエラーが届くため .status が 429 にならず、本文の error.type や
// メッセージ文言で判断するしかない。判定ルール（rateLimit.ts の isStatuslessThrottle）:
//   - type が 'rate_limit_error' / 'overloaded_error' → true
//   - type が 'invalid_request_error' で、メッセージが "Too many requests" で始まり
//     "wait" / "try again" を含む → true（一部ゲートウェイがスロットリングをこの形で返すため）
//   - それ以外（api_error、authentication_error、billing_error、単なる文言の一致など）→ false
// 誤って true にすると、認証エラー等の恒久的なエラーを延々とリトライしてしまう。
describe('isRateLimitError — statusless provider errors', () => {
  const throttleMessage = JSON.stringify({
    message:
      'Too many requests, please wait before trying again. You have sent too many requests.  Wait before trying again.',
  });

  // 【補足】it.each はテーブル駆動テスト（JUnit の @ParameterizedTest に相当）。各行は
  // [error.type, error.message, 期待値] で、テスト名の %s に順に埋め込まれる。
  // 本物の Anthropic SDK を使い、fetch だけをモック（vi.fn）にして SSE の error イベントを 1 つだけ返す
  // Response を渡すことで、SDK が実際に投げる例外オブジェクトの形を再現している。
  it.each([
    [
      'api_error',
      'Streaming error: 404: Rate limit exceeded on Anthropic API.',
      false,
    ],
    ['api_error', 'Streaming error: 404: Model not found.', false],
    ['api_error', 'Streaming error: 404: Account quota exceeded.', false],
    [
      'api_error',
      'Invalid prompt containing Rate limit exceeded on Anthropic API.',
      false,
    ],
    [
      'authentication_error',
      'Streaming error: 404: Rate limit exceeded on Anthropic API.',
      false,
    ],
    ['invalid_request_error', throttleMessage, true],
    [
      'invalid_request_error',
      'Too many requests, please wait before trying again.',
      true,
    ],
    [
      'invalid_request_error',
      JSON.stringify({
        message: 'Too many requests are not permitted for this key',
      }),
      false,
    ],
    ['rate_limit_error', 'Rate limit reached', true],
    ['overloaded_error', 'Overloaded', true],
    ['invalid_request_error', 'Invalid messages parameter', false],
    ['authentication_error', throttleMessage, false],
    ['billing_error', throttleMessage, false],
    ['invalid_request_error', 'Please try again with a valid model', false],
    [
      'invalid_request_error',
      'Invalid prompt containing Too many requests',
      false,
    ],
  ])(
    'detects actual SDK SSE %s / %s as %s',
    async (type, message, expected) => {
      const response = new Response(
        `event: error\ndata: ${JSON.stringify({ type: 'error', error: { type, message } })}\n\n`,
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      );
      let error: unknown;
      try {
        const client = new Anthropic({
          apiKey: 'test-key',
          maxRetries: 0,
          fetch: vi.fn().mockResolvedValue(response),
        });
        const stream = await client.messages.create({
          model: 'test-model',
          max_tokens: 16,
          messages: [{ role: 'user', content: 'test' }],
          stream: true,
        });
        for await (const _chunk of stream) {
          // This response contains only an error event.
          // このレスポンスには error イベントしか含まれない（ループ本体は実行されず、反復中に例外が投げられる）。
        }
      } catch (caught) {
        error = caught;
      }
      // 【補足】前提確認: SDK の例外は 429 ステータスを持たない（= ステータス以外の情報で判定していることの保証）。
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toHaveProperty('status', 429);
      expect(isRateLimitError(error)).toBe(expected);
    },
  );

  it.each(['rate_limit_error', 'overloaded_error'])(
    'detects structured %s without a status',
    (type) => {
      expect(
        isRateLimitError({
          error: { type, message: 'Temporarily unavailable' },
        }),
      ).toBe(true);
    },
  );

  // 【補足】数値ステータス（401 / 404）が明示されていれば、本文の type や文言よりそちらを優先する。
  // 401（認証失敗）を本文の 'rate_limit_error' に釣られてリトライしないため。
  it('keeps explicit non-retryable numeric status authoritative', () => {
    expect(
      isRateLimitError({
        status: 401,
        error: { type: 'rate_limit_error', message: throttleMessage },
      }),
    ).toBe(false);
    expect(
      isRateLimitError({
        status: 404,
        error: {
          type: 'api_error',
          message:
            'Streaming error: 404: Rate limit exceeded on Anthropic API.',
        },
      }),
    ).toBe(false);
  });

  // 【補足】構造（type）を持たない素の Error は、文言が「Too many requests」でもレート制限と判定しない。
  // 任意のエラーメッセージに偶然含まれた文言で誤判定するのを避けるため。
  it('does not retry an unstructured message just because it mentions throttling', () => {
    expect(
      isRateLimitError(
        new Error('Too many requests, please wait before trying again.'),
      ),
    ).toBe(false);
  });
});

// 【補足】さまざまなエラー形状（JSON 文字列、503、非数値コード + .status、SSE 埋め込み）での判定結果の確認。
describe('isRateLimitError — return shape', () => {
  it('should detect GLM rate limit JSON string', () => {
    const info = isRateLimitError(
      '{"error":{"code":"1302","message":"您的账户已达到速率限制，请您控制请求频率"}}',
    );
    expect(info).toBe(true);
  });

  it('should treat HTTP 503 as rate-limit', () => {
    const error: HttpError = new Error('Service Unavailable');
    error.status = 503;
    const info = isRateLimitError(error);
    expect(info).toBe(true);
  });

  it('should return null for non-rate-limit errors', () => {
    expect(isRateLimitError(new Error('Connection refused'))).toBe(false);
  });

  it('should fall through JSON-in-message non-numeric code when Error has .status', () => {
    // Some middleware wraps errors into plain Error instances with the
    // provider error serialised into .message AND augments .status. The
    // JSON-in-message parse must not short-circuit with null when the
    // embedded code is non-numeric — the .status on the Error should win.
    // 一部のミドルウェアは、プロバイダーのエラーを .message にシリアライズした素の Error で包み、さらに .status を
    // 付け足す。埋め込まれたコードが数値でない場合に、メッセージ内 JSON の解析が null を返して判定を打ち切っては
    // ならない — Error の .status（ここでは 429）が採用されるべきである。
    const error: HttpError = new Error(
      '{"error":{"code":"Throttling.AllocationQuota","message":"Allocated quota exceeded"}}',
    );
    error.status = 429;
    expect(isRateLimitError(error)).toBe(true);
  });

  it('should fall through ApiError with non-numeric code when .status is set', () => {
    // DashScope/OpenAI-SDK shape: RateLimitError with .status=429 but
    // .error.code is a non-numeric string. Must still be recognised as a
    // rate limit via the .status fallback.
    // DashScope / OpenAI SDK の形: .status=429 の RateLimitError だが、.error.code は数値でない文字列。
    // それでも .status へのフォールバックでレート制限と認識されなければならない。
    const error = Object.assign(new Error('429 Allocated quota exceeded'), {
      status: 429,
      error: {
        code: 'Throttling.AllocationQuota',
        message: 'Allocated quota exceeded',
      },
    });
    expect(isRateLimitError(error)).toBe(true);
  });

  it('should detect DashScope SSE-embedded 429 (Throttling.AllocationQuota)', () => {
    // Reproduces the production error seen from DashScope when the stream
    // opens with HTTP 200 and the throttling is surfaced mid-stream as an
    // SSE `event:error` frame. The OpenAI SDK preserves the raw SSE payload
    // in error.message, with no numeric `.status` on the error object.
    // DashScope で本番環境に実際に出たエラーを再現する: ストリームは HTTP 200 で始まり、スロットリングは
    // ストリーム途中で SSE（Server-Sent Events）の `event:error` フレームとして届く。OpenAI SDK は生の SSE
    // ペイロードを error.message にそのまま残し、エラーオブジェクトには数値の `.status` が付かない。
    // 【補足】そのためメッセージ内の ':HTTP_STATUS/429' 行から 429 を読み取って判定する。
    const error = new Error(
      'id:1\nevent:error\n:HTTP_STATUS/429\ndata:{"request_id":"70acdc21-a546-489a-b5d6-650df970a4ef","code":"Throttling.AllocationQuota","message":"Allocated quota exceeded, please increase your quota limit."}',
    );
    expect(isRateLimitError(error)).toBe(true);
  });
});

// 【補足】診断情報の抽出（getRateLimitErrorDetails）と待ち時間計算（getRateLimitRetryDelayMs）のテスト。
// 診断情報はリトライ時のログやデバッグ表示に使われ、transport は「どの経路でエラーが届いたか」を示す:
//   'sse'（メッセージに event:error / HTTP_STATUS/ を含む）、'http'（.status がある）、'unknown'（どちらでもない）。
// 待ち時間計算は utils/retryPolicy.ts の getRetryDelayMs に委譲しており、ここでは Retry-After ヘッダーを
// 「最低待ち時間」として扱う（ただし maxDelayMs で上限を掛ける）挙動を確認する。
describe('rate-limit retry diagnostics', () => {
  it('should extract structured details from SSE-embedded rate-limit errors', () => {
    const error = new Error(
      'id:1\nevent:error\n:HTTP_STATUS/429\ndata:{"request_id":"70acdc21-a546-489a-b5d6-650df970a4ef","code":"Throttling.AllocationQuota","message":"Allocated quota exceeded"}',
    );

    expect(getRateLimitErrorDetails(error)).toEqual({
      statusCode: 429,
      providerCode: 'Throttling.AllocationQuota',
      providerMessage: 'Allocated quota exceeded',
      requestId: '70acdc21-a546-489a-b5d6-650df970a4ef',
      transport: 'sse',
    });
  });

  // 【補足】SSE の data 行が JSON オブジェクトでない（null）場合は、プロバイダー情報を省き
  // ステータスと transport だけを返す（例外を投げない）。
  it('should ignore non-object SSE JSON payloads in diagnostics', () => {
    const error = new Error('id:1\nevent:error\n:HTTP_STATUS/429\ndata:null');

    expect(getRateLimitErrorDetails(error)).toEqual({
      statusCode: 429,
      transport: 'sse',
    });
  });

  it('should extract structured details from HTTP-shaped rate-limit errors', () => {
    const error = Object.assign(new Error('Too many requests'), {
      status: 429,
      error: {
        code: 'rate_limit_exceeded',
        message: 'Rate limit exceeded',
      },
    });

    expect(getRateLimitErrorDetails(error)).toEqual({
      statusCode: 429,
      providerCode: 'rate_limit_exceeded',
      providerMessage: 'Rate limit exceeded',
      transport: 'http',
    });
  });

  it('should extract nested JSON provider details from error messages', () => {
    const error = new Error(
      '{"error":{"code":"429","message":"Throttling: TPM limit reached"}}',
    );

    expect(getRateLimitErrorDetails(error)).toEqual({
      providerCode: '429',
      providerMessage: 'Throttling: TPM limit reached',
      transport: 'unknown',
    });
  });

  it('decodes statusless SSE throttle details for diagnostics', () => {
    const providerMessage =
      'Too many requests, please wait before trying again. You have sent too many requests. Wait before trying again.';
    const error = new Error(
      JSON.stringify({
        type: 'error',
        error: {
          type: 'invalid_request_error',
          message: JSON.stringify({ message: providerMessage }),
        },
      }),
    );

    expect(getRateLimitErrorDetails(error)).toEqual({
      providerCode: 'invalid_request_error',
      // The same value again on its own field: `providerCode` is the collapsed
      // `code ?? type`, so a body carrying both would otherwise hide the type
      // from the classifier's permanence guard.
      // 同じ値を独立したフィールドにも重ねて入れる: `providerCode` は `code ?? type` を 1 つにまとめた値なので、
      // code と type の両方を持つ本文だと type が隠れてしまい、分類器（retryErrorClassification.ts）の
      // 「恒久的なエラーか」を見るガードが type を参照できなくなるため。
      providerType: 'invalid_request_error',
      providerMessage,
      transport: 'unknown',
    });
  });

  it('should extract request id from top-level nested JSON error messages', () => {
    const error = new Error(
      '{"request_id":"req-123","error":{"code":"429","message":"Throttling: TPM limit reached"}}',
    );

    expect(getRateLimitErrorDetails(error)).toEqual({
      providerCode: '429',
      providerMessage: 'Throttling: TPM limit reached',
      requestId: 'req-123',
      transport: 'unknown',
    });
  });

  // 【補足】指数バックオフの基本形: attempt 0 と 1 は初期値 60 秒、2 で 2 倍の 120 秒、
  // 以降も倍々で増えるが maxDelayMs（300 秒）で頭打ちになる。
  it('should increase retry delay by attempt and cap at the maximum', () => {
    expect(
      getRateLimitRetryDelayMs(0, {
        initialDelayMs: 60_000,
        maxDelayMs: 300_000,
      }),
    ).toBe(60_000);
    expect(
      getRateLimitRetryDelayMs(1, {
        initialDelayMs: 60_000,
        maxDelayMs: 300_000,
      }),
    ).toBe(60_000);
    expect(
      getRateLimitRetryDelayMs(2, {
        initialDelayMs: 60_000,
        maxDelayMs: 300_000,
      }),
    ).toBe(120_000);
    expect(
      getRateLimitRetryDelayMs(10, {
        initialDelayMs: 60_000,
        maxDelayMs: 300_000,
      }),
    ).toBe(300_000);
  });

  // 【補足】以下の Retry-After 系テストの考え方: 最終的な待ち時間 = min(max(バックオフ値, Retry-After), maxDelayMs)。
  // Retry-After は秒数（'180'）または HTTP 日付形式で、error.headers / error.response.headers のどちらにあってもよく、
  // 普通のオブジェクトでも Headers 風（get メソッドを持つ）オブジェクトでも、キーの大文字小文字が違っても読める。
  // 不正な値・過去の日付・null/undefined のヘッダーは無視してバックオフ値を使う（例外にしない）。
  it('should use Retry-After as a minimum delay when it is longer than exponential backoff', () => {
    const error = Object.assign(new Error('Too many requests'), {
      status: 429,
      headers: { 'retry-after': '180' },
    });

    expect(
      getRateLimitRetryDelayMs(1, {
        initialDelayMs: 60_000,
        maxDelayMs: 300_000,
        error,
      }),
    ).toBe(180_000);
  });

  it('should keep exponential backoff when Retry-After is shorter', () => {
    const error = Object.assign(new Error('Too many requests'), {
      status: 429,
      headers: { 'retry-after': '30' },
    });

    expect(
      getRateLimitRetryDelayMs(2, {
        initialDelayMs: 60_000,
        maxDelayMs: 300_000,
        error,
      }),
    ).toBe(120_000);
  });

  it('should cap long Retry-After values at the maximum delay', () => {
    const error = Object.assign(new Error('Too many requests'), {
      status: 429,
      headers: { 'retry-after': '600' },
    });

    expect(
      getRateLimitRetryDelayMs(1, {
        initialDelayMs: 60_000,
        maxDelayMs: 300_000,
        error,
      }),
    ).toBe(300_000);
  });

  it('should read Retry-After from response headers', () => {
    const error = Object.assign(new Error('Too many requests'), {
      status: 429,
      response: {
        headers: { 'retry-after': '180' },
      },
    });

    expect(
      getRateLimitRetryDelayMs(1, {
        initialDelayMs: 60_000,
        maxDelayMs: 300_000,
        error,
      }),
    ).toBe(180_000);
  });

  it('should read Retry-After from Headers-like objects', () => {
    const error = Object.assign(new Error('Too many requests'), {
      status: 429,
      headers: {
        get: (name: string) => (name === 'retry-after' ? '180' : null),
      },
    });

    expect(
      getRateLimitRetryDelayMs(1, {
        initialDelayMs: 60_000,
        maxDelayMs: 300_000,
        error,
      }),
    ).toBe(180_000);
  });

  it('should read Retry-After headers case-insensitively', () => {
    const error = Object.assign(new Error('Too many requests'), {
      status: 429,
      headers: { 'Retry-After': '180' },
    });

    expect(
      getRateLimitRetryDelayMs(1, {
        initialDelayMs: 60_000,
        maxDelayMs: 300_000,
        error,
      }),
    ).toBe(180_000);
  });

  // 【補足】vi.useFakeTimers + setSystemTime で「現在時刻」を固定し、HTTP 日付形式の Retry-After
  // （現在から 3 分後）が 180 秒に換算されることを決定的に検証する。finally で実時間に戻して他テストへの影響を防ぐ。
  it('should read HTTP-date Retry-After values', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));

    try {
      const error = Object.assign(new Error('Too many requests'), {
        status: 429,
        headers: { 'retry-after': 'Thu, 01 Jan 2026 00:03:00 GMT' },
      });

      expect(
        getRateLimitRetryDelayMs(1, {
          initialDelayMs: 60_000,
          maxDelayMs: 300_000,
          error,
        }),
      ).toBe(180_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it('should ignore past HTTP-date Retry-After values', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:03:00.000Z'));

    try {
      const error = Object.assign(new Error('Too many requests'), {
        status: 429,
        headers: { 'retry-after': 'Thu, 01 Jan 2026 00:00:00 GMT' },
      });

      expect(
        getRateLimitRetryDelayMs(1, {
          initialDelayMs: 60_000,
          maxDelayMs: 300_000,
          error,
        }),
      ).toBe(60_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it('should ignore malformed Retry-After values', () => {
    const error = Object.assign(new Error('Too many requests'), {
      status: 429,
      headers: { 'retry-after': 'not a retry-after value' },
    });

    expect(
      getRateLimitRetryDelayMs(1, {
        initialDelayMs: 60_000,
        maxDelayMs: 300_000,
        error,
      }),
    ).toBe(60_000);
  });

  it('should ignore null direct headers', () => {
    const error = Object.assign(new Error('Too many requests'), {
      status: 429,
      headers: null,
    });

    expect(
      getRateLimitRetryDelayMs(1, {
        initialDelayMs: 60_000,
        maxDelayMs: 300_000,
        error,
      }),
    ).toBe(60_000);
  });

  it('should ignore undefined direct headers', () => {
    const error = Object.assign(new Error('Too many requests'), {
      status: 429,
      headers: undefined,
    });

    expect(
      getRateLimitRetryDelayMs(1, {
        initialDelayMs: 60_000,
        maxDelayMs: 300_000,
        error,
      }),
    ).toBe(60_000);
  });

  it('should ignore null response headers', () => {
    const error = Object.assign(new Error('Too many requests'), {
      status: 429,
      response: {
        headers: null,
      },
    });

    expect(
      getRateLimitRetryDelayMs(1, {
        initialDelayMs: 60_000,
        maxDelayMs: 300_000,
        error,
      }),
    ).toBe(60_000);
  });

  it('should ignore undefined response headers', () => {
    const error = Object.assign(new Error('Too many requests'), {
      status: 429,
      response: {
        headers: undefined,
      },
    });

    expect(
      getRateLimitRetryDelayMs(1, {
        initialDelayMs: 60_000,
        maxDelayMs: 300_000,
        error,
      }),
    ).toBe(60_000);
  });
});
