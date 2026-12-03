/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import {
  parseAndFormatApiError,
  REPETITIVE_TOOL_CALLS_HINT,
} from './errorParsing.js';
import { AuthType } from '../core/contentGenerator.js';
import type { StructuredError } from '../core/turn.js';

// 【補足】このファイルの役割: errorParsing.ts の parseAndFormatApiError の単体テスト。
// この関数は LLM API 呼び出しで発生したエラー（文字列・Error・StructuredError・JSON 文字列など様々な形）を、
// ユーザーに表示する 1 行の「[API Error: ...]」形式に整形する。認証方式（AuthType）に応じて
// 429（レート制限）時の案内文を付け足し、特定の拒否理由には回復手順のヒントを付ける。
// 主な呼び出し元: packages/cli/src/ui/hooks/use-llm-stream.ts（対話 UI）、
// packages/cli/src/nonInteractiveCli.ts（非対話モード）など。
// 主な検証観点: JSON エラー本文の解釈、cause の表示、二重整形の防止（冪等性 idempotency）、
// リクエスト ID（request_id）の表示と、端末制御文字を含む悪意ある ID の除去。
describe('parseAndFormatApiError', () => {
  // 【補足】Qwen サブスクリプションの利用枠エラーは、subscriptionQuota マーカーが付いているときだけ
  // 第 3 引数の翻訳関数（translate）で多言語メッセージに置き換える。マーカーなしなら翻訳しない。
  it('only translates marked subscription errors', () => {
    const translate = vi.fn(() => 'translated quota');
    const message =
      "You've used up your weekly credits. Please try again after the reset.";
    expect(
      parseAndFormatApiError(
        { message, status: 403 },
        AuthType.QWEN_SUBSCRIPTION,
        translate,
      ),
    ).toBe(`[API Error: ${message}]`);
    expect(translate).not.toHaveBeenCalled();
    const quota = { type: 'subscription_quota', memberType: 'pro' };
    expect(
      parseAndFormatApiError(
        { message, status: 402, subscriptionQuota: quota },
        AuthType.QWEN_SUBSCRIPTION,
        translate,
      ),
    ).toBe('[API Error: translated quota]');
  });
  // 【補足】サブスクリプションの 429 では、サーバーのメッセージをそのまま使い、
  // クライアント側の一般的な「しばらく待って再試行」案内は付け足さない。
  it('keeps subscription rate-limit text without adding client advice', () => {
    expect(
      parseAndFormatApiError(
        {
          status: 429,
          message: 'Concurrent request limit exceeded (principal scope)',
        },
        AuthType.QWEN_SUBSCRIPTION,
      ),
    ).toBe('[API Error: Concurrent request limit exceeded (principal scope)]');
  });
  // 【補足】429 のとき認証方式ごとに付く案内文の一部。Vertex AI 利用時と Gemini（AI Studio）利用時で異なる。
  const vertexMessage = 'request a quota increase through Vertex';
  const geminiMessage = 'request a quota increase through AI Studio';

  // 【補足】「got status: 400 ... {JSON}」のように文字列中に埋め込まれた JSON エラー本文から
  // message と status を取り出して整形する。以降、429 の案内文付与、JSON でない／壊れた JSON は
  // 原文のまま包む、status 欄がなければ省略、エラー本文の中にさらに JSON が入れ子になったケースを確認する。
  it('should format a valid API error JSON', () => {
    const errorMessage =
      'got status: 400 Bad Request. {"error":{"code":400,"message":"API key not valid. Please pass a valid API key.","status":"INVALID_ARGUMENT"}}';
    const expected =
      '[API Error: API key not valid. Please pass a valid API key. (Status: INVALID_ARGUMENT)]';
    expect(parseAndFormatApiError(errorMessage)).toBe(expected);
  });

  it('should format a 429 API error with the default message', () => {
    const errorMessage =
      'got status: 429 Too Many Requests. {"error":{"code":429,"message":"Rate limit exceeded","status":"RESOURCE_EXHAUSTED"}}';
    const result = parseAndFormatApiError(errorMessage, undefined);
    expect(result).toContain('[API Error: Rate limit exceeded');
    expect(result).toContain(
      'Possible quota limitations in place or slow response times detected. Please wait and try again later.',
    );
  });

  it('should format a 429 API error with the vertex message', () => {
    const errorMessage =
      'got status: 429 Too Many Requests. {"error":{"code":429,"message":"Rate limit exceeded","status":"RESOURCE_EXHAUSTED"}}';
    const result = parseAndFormatApiError(errorMessage, AuthType.USE_VERTEX_AI);
    expect(result).toContain('[API Error: Rate limit exceeded');
    expect(result).toContain(vertexMessage);
  });

  it('should return the original message if it is not a JSON error', () => {
    const errorMessage = 'This is a plain old error message';
    expect(parseAndFormatApiError(errorMessage)).toBe(
      `[API Error: ${errorMessage}]`,
    );
  });

  it('should return the original message for malformed JSON', () => {
    const errorMessage = '[Stream Error: {"error": "malformed}';
    expect(parseAndFormatApiError(errorMessage)).toBe(
      `[API Error: ${errorMessage}]`,
    );
  });

  it('should handle JSON that does not match the ApiError structure', () => {
    const errorMessage = '[Stream Error: {"not_an_error": "some other json"}]';
    expect(parseAndFormatApiError(errorMessage)).toBe(
      `[API Error: ${errorMessage}]`,
    );
  });

  it('should omit status when the API error has no status field', () => {
    const errorMessage =
      '{"error":{"code":1302,"message":"您的账户已达到速率限制，请您控制请求频率"}}';
    expect(parseAndFormatApiError(errorMessage)).toBe(
      '[API Error: 您的账户已达到速率限制，请您控制请求频率]',
    );
  });

  it('should format a nested API error', () => {
    const nestedErrorMessage = JSON.stringify({
      error: {
        code: 429,
        message:
          "Gemini 2.5 Pro Preview doesn't have a free quota tier. For more information on this error, head to: https://ai.google.dev/gemini-api/docs/rate-limits.",
        status: 'RESOURCE_EXHAUSTED',
      },
    });

    const errorMessage = JSON.stringify({
      error: {
        code: 429,
        message: nestedErrorMessage,
        status: 'Too Many Requests',
      },
    });

    const result = parseAndFormatApiError(errorMessage, AuthType.USE_GEMINI);
    expect(result).toContain('Gemini 2.5 Pro Preview');
    expect(result).toContain(geminiMessage);
  });

  it('should format a StructuredError', () => {
    const error: StructuredError = {
      message: 'A structured error occurred',
      status: 500,
    };
    const expected = '[API Error: A structured error occurred]';
    expect(parseAndFormatApiError(error)).toBe(expected);
  });

  // 【補足】Error の cause（原因エラー）の code とメッセージを「(cause: ...)」として表示する。
  // 「Connection error.」だけでは接続拒否なのか DNS 失敗なのか分からないため。
  it('should include the underlying cause of an Error', () => {
    const cause = Object.assign(new Error('fetch failed'), {
      code: 'ECONNREFUSED',
    });
    const error = new Error('Connection error.', { cause });

    expect(parseAndFormatApiError(error)).toBe(
      '[API Error: Connection error. (cause: ECONNREFUSED: fetch failed)]',
    );
  });

  it('should preserve a plain Error message when there is no cause', () => {
    expect(parseAndFormatApiError(new Error('Connection error.'))).toBe(
      '[API Error: Connection error.]',
    );
  });

  it('should include details from an AggregateError cause', () => {
    const cause = Object.assign(new Error('connect failed'), {
      code: 'ECONNREFUSED',
    });
    const error = new Error('Connection error.', {
      cause: new AggregateError([cause]),
    });

    expect(parseAndFormatApiError(error)).toContain('ECONNREFUSED');
  });

  it('should format a 429 StructuredError with the vertex message', () => {
    const error: StructuredError = {
      message: 'Rate limit exceeded',
      status: 429,
    };
    const result = parseAndFormatApiError(error, AuthType.USE_VERTEX_AI);
    expect(result).toContain('[API Error: Rate limit exceeded]');
    expect(result).toContain(vertexMessage);
  });

  it('should handle an unknown error type', () => {
    const error = 12345;
    const expected = '[API Error: An unknown error occurred.]';
    expect(parseAndFormatApiError(error)).toBe(expected);
  });

  // 【補足】Qwen OAuth の利用枠メッセージや「Quota exhausted:」で始まる利用枠枯渇メッセージは、
  // すでにユーザー向けに書かれた文なので「[API Error: …]」で包まず、そのまま表示する。
  it.each([
    'Qwen OAuth quota exceeded: retry after 12:00 UTC',
    'Qwen OAuth free tier has been discontinued for this model',
  ])('should return Qwen quota messages unchanged: %s', (message) => {
    const error: StructuredError = { message, status: 429 };

    expect(parseAndFormatApiError(error)).toBe(message);
  });

  it('should surface a friendly quota-exhaustion message verbatim (string)', () => {
    const message =
      'Quota exhausted: Your token-plan 1-week quota has been exhausted. The quota will reset at 07-27 09:25:00 UTC.\n\nPlease retry after the reset time, or switch to another API key / auth method.';
    // Must NOT be re-wrapped in "[API Error: …]" and must NOT pick up the
    // misleading "please wait and try again later" transient-throttle suffix.
    // （「[API Error: …]」で包み直してはならず、一時的な制限向けの誤解を招く
    // 「しばらく待ってから再試行してください」という末尾文も付けてはならない。）
    expect(parseAndFormatApiError(message)).toBe(message);
  });

  it('should surface a friendly quota-exhaustion StructuredError.message verbatim', () => {
    const message =
      'Quota exhausted: Your token-plan 1-week quota has been exhausted. The quota will reset at 07-27 09:25:00 UTC.\n\nPlease retry after the reset time, or switch to another API key / auth method.';
    const error: StructuredError = { message, status: 429 };
    expect(parseAndFormatApiError(error, AuthType.USE_OPENAI)).toBe(message);
  });

  // Idempotency — added after a customer report where a 4xx in non-interactive
  // mode produced "[API Error: [API Error: ...]]". The non-interactive runner
  // formats once, prints, then throws an Error whose .message is the formatted
  // string; the top-level handleError used to call this function again on
  // that string and double-wrap it. Returning already-formatted input
  // unchanged is the safety net that keeps the symptom from coming back even
  // if a future code path forgets to mark its throws.
  //
  // 日本語
  // 冪等性（idempotency）— ある顧客から、非対話モードで 4xx が起きると
  // 「[API Error: [API Error: ...]]」と表示されたという報告を受けて追加した。非対話モードの実行処理は
  // 1 回整形して表示し、その整形済み文字列を .message に持つ Error を throw する。トップレベルの
  // handleError が以前はその文字列に対してこの関数を再度呼び、二重に包んでいた。整形済みの入力は
  // そのまま返すことが安全網となり、将来どこかのコード経路が throw に印を付け忘れても症状が再発しない。
  // 【注意: 実装との差異】このコメントは冪等性について述べているが、直後にあるのは
  // 'repeated tool-call rejection' の describe で、冪等性のテストはその次の describe('idempotency') にある
  // （コメントの位置がずれている。テスト自体の動作には影響しない）。
  //
  // 【補足】'repeated tool-call rejection': 同じツール呼び出しを何ラウンドも繰り返した会話履歴を
  // サーバー側が 400 で拒否した場合、エラーの後ろに回復手順のヒント（REPETITIVE_TOOL_CALLS_HINT:
  // 対象セッションを /compress で圧縮する、または新しいセッションを始める）を付ける。
  // StructuredError・JSON 本文・素の文字列のどの形でもヒントが付くこと、二重に付かないこと、
  // 他の 400 エラーには付かないことを確認する。
  describe('repeated tool-call rejection', () => {
    const rejection =
      'Repetitive tool calls detected in the conversation history. The same tool call with identical name and arguments has been repeated across multiple consecutive rounds.';

    it('adds the recovery hint to a StructuredError', () => {
      const error: StructuredError = {
        message: `400 ${rejection}`,
        status: 400,
      };
      expect(parseAndFormatApiError(error)).toBe(
        `[API Error: 400 ${rejection}]${REPETITIVE_TOOL_CALLS_HINT}`,
      );
    });

    it('adds the recovery hint to a JSON error payload', () => {
      const payload = JSON.stringify({
        error: { code: 'invalid_parameter_error', message: rejection },
      });
      expect(parseAndFormatApiError(`400 status code ${payload}`)).toBe(
        `[API Error: ${rejection}]${REPETITIVE_TOOL_CALLS_HINT}`,
      );
    });

    it('adds the recovery hint to a plain string', () => {
      expect(parseAndFormatApiError(rejection)).toBe(
        `[API Error: ${rejection}]${REPETITIVE_TOOL_CALLS_HINT}`,
      );
    });

    // 【補足】ヒントは「qwen --resume <session-id> -p "/compress"」で拒否されたセッション自体を対象にし、
    // /clear を持たないクライアント（SDK・IDE 連携等）向けに「新しいセッションを始める」代替案も示す。
    it('targets the rejected session and offers a fallback for clients without /clear', () => {
      const message = parseAndFormatApiError(rejection);
      expect(message).toContain('qwen --resume <session-id> -p "/compress"');
      expect(message).toContain('start a new session');
      expect(message).not.toContain('/clear');
    });

    it('returns an already-hinted message unchanged', () => {
      const formatted = parseAndFormatApiError(rejection);
      expect(parseAndFormatApiError(formatted)).toBe(formatted);
      expect(parseAndFormatApiError({ message: formatted, status: 400 })).toBe(
        formatted,
      );
    });

    it('leaves other 400 errors without the hint', () => {
      expect(
        parseAndFormatApiError({
          message: '400 Invalid tool schema',
          status: 400,
        }),
      ).toBe('[API Error: 400 Invalid tool schema]');
    });
  });

  // 【補足】冪等性: 「[API Error: 」で始まる整形済みの文字列／StructuredError.message は、
  // 429 の案内文付きのものも含めてそのまま返す（二重に包まない）ことを確認する。
  describe('idempotency', () => {
    it('returns an already-formatted plain string unchanged', () => {
      const formatted =
        '[API Error: 402 Model X is not available for billing.]';
      expect(parseAndFormatApiError(formatted)).toBe(formatted);
    });

    it('returns an already-formatted 429 plain string with quota guidance unchanged', () => {
      const formatted =
        '[API Error: Rate limit exceeded (Status: RESOURCE_EXHAUSTED)]\nPossible quota limitations in place or slow response times detected. Please wait and try again later.';
      expect(parseAndFormatApiError(formatted)).toBe(formatted);
    });

    it('returns an already-formatted StructuredError.message unchanged', () => {
      const formatted =
        '[API Error: 402 Model X is not available for billing.]';
      const error: StructuredError = { message: formatted, status: 402 };
      expect(parseAndFormatApiError(error)).toBe(formatted);
    });

    it('returns an already-formatted 429 StructuredError.message with quota guidance unchanged', () => {
      const formatted =
        '[API Error: Rate limit exceeded]\nPossible quota limitations in place or slow response times detected. Please wait and try again later.';
      const error: StructuredError = { message: formatted, status: 429 };
      expect(parseAndFormatApiError(error)).toBe(formatted);
    });

    it('returns an already-formatted 429 USE_GEMINI message unchanged', () => {
      const formatted =
        '[API Error: Rate limit exceeded]\nPlease wait and try again later. To increase your limits, request a quota increase through AI Studio, or switch to another /auth method';
      expect(parseAndFormatApiError(formatted, AuthType.USE_GEMINI)).toBe(
        formatted,
      );
    });

    it('returns an already-formatted 429 VERTEX message unchanged', () => {
      const formatted =
        '[API Error: Rate limit exceeded]\nPlease wait and try again later. To increase your limits, request a quota increase through Vertex, or switch to another /auth method';
      expect(parseAndFormatApiError(formatted, AuthType.USE_VERTEX_AI)).toBe(
        formatted,
      );
    });

    it('still wraps a raw message that merely contains the prefix mid-string', () => {
      // Defensive: the prefix check anchors at the start, so a message that
      // simply mentions the literal "[API Error: " inside a longer sentence
      // must still be wrapped (otherwise we'd silently drop the wrap).
      // （防御的な確認: 接頭辞のチェックは文字列の先頭に固定されているので、長い文の途中で
      // "[API Error: " という文字列に触れているだけのメッセージは、やはり包まなければならない
      // （そうしないと黙って包みが落ちてしまう）。）
      const raw = 'see [API Error: 502] in the upstream log for details';
      expect(parseAndFormatApiError(raw)).toBe(`[API Error: ${raw}]`);
    });
  });

  // Strict OpenAI-compatible backends (vLLM/SGLang) reject requests with a 400
  // whose body openai-node fails to capture, so the CLI shows only
  // "[API Error: 400 status code (no body)]" and the user has no traceable id
  // to quote to their provider. The SDK does stamp `x-request-id` onto
  // APIError.headers, so surface it on the user-facing line.
  // See https://github.com/QwenLM/qwen-code/issues/14115
  //
  // 日本語
  // 厳格な OpenAI 互換バックエンド（vLLM/SGLang）は、openai-node が本文を取得できない 400 で
  // リクエストを拒否することがあり、そのとき CLI には「[API Error: 400 status code (no body)]」しか表示されず、
  // ユーザーはプロバイダーに問い合わせる際に提示できる追跡用 ID を持たない。SDK は `x-request-id` を
  // APIError.headers に記録しているので、それをユーザー向けの行に表示する。
  // https://github.com/QwenLM/qwen-code/issues/14115 を参照。
  // 【補足】以下のテストでは、ID の取得元（StructuredError.requestId、Headers オブジェクト、
  // プレーンなヘッダー記録、response.headers の入れ子、requestID / request_id / response_id の表記揺れ、
  // cause の連鎖、メッセージ中の JSON）と、空 ID・制御文字入り ID・長すぎる ID・重複表示の扱いを確認する。
  describe('request id surfacing', () => {
    const REQUEST_ID = 'a30a1854-1925-4da8-8803-73fee2865116';
    const BODYLESS = '400 status code (no body)';

    it('appends an already-resolved StructuredError.requestId', () => {
      const error: StructuredError = {
        message: BODYLESS,
        status: 400,
        requestId: REQUEST_ID,
      };

      expect(parseAndFormatApiError(error)).toBe(
        `[API Error: ${BODYLESS} (request_id: ${REQUEST_ID})]`,
      );
    });

    it('reads x-request-id off a live error carrying a real Headers instance', () => {
      // openai-node 5.x assigns a genuine `Headers` to APIError.headers, where
      // bracket access (`headers['x-request-id']`) reads undefined.
      // （openai-node 5.x は APIError.headers に本物の `Headers` オブジェクトを代入するので、
      // ブラケットアクセス（`headers['x-request-id']`）では undefined になる。
      // 【補足】そのため実装は headers.get() を使う必要がある。）
      const headers = new Headers();
      headers.set('x-request-id', REQUEST_ID);
      const error = Object.assign(new Error(BODYLESS), {
        status: 400,
        headers,
      });

      expect(parseAndFormatApiError(error)).toBe(
        `[API Error: ${BODYLESS} (request_id: ${REQUEST_ID})]`,
      );
    });

    it.each(['x-request-id', 'X-Request-Id'])(
      'reads %s off a live error carrying a plain header record',
      (headerName) => {
        const error = Object.assign(new Error(BODYLESS), {
          status: 400,
          headers: { [headerName]: REQUEST_ID },
        });

        expect(parseAndFormatApiError(error)).toBe(
          `[API Error: ${BODYLESS} (request_id: ${REQUEST_ID})]`,
        );
      },
    );

    it('reads x-request-id off a nested response.headers record', () => {
      // Gaxios-shaped Gemini/Vertex failures nest the header record under
      // `error.response.headers` instead of stamping it on the error itself.
      // （Gaxios 形式の Gemini/Vertex のエラーでは、ヘッダー記録がエラー自身ではなく
      // `error.response.headers` の下に入れ子になっている。）
      const error = Object.assign(new Error(BODYLESS), {
        status: 400,
        response: { headers: { 'x-request-id': REQUEST_ID } },
      });

      expect(parseAndFormatApiError(error)).toBe(
        `[API Error: ${BODYLESS} (request_id: ${REQUEST_ID})]`,
      );
    });

    it.each(['requestID', 'request_id', 'response_id'])(
      'reads the provider id off the %s spelling',
      (key) => {
        const error = Object.assign(new Error(BODYLESS), {
          status: 400,
          [key]: REQUEST_ID,
        });

        expect(parseAndFormatApiError(error)).toBe(
          `[API Error: ${BODYLESS} (request_id: ${REQUEST_ID})]`,
        );
      },
    );

    it('prefers an explicit .requestId over the other spellings', () => {
      const error = Object.assign(new Error(BODYLESS), {
        status: 400,
        requestId: REQUEST_ID,
        request_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      });

      expect(parseAndFormatApiError(error)).toBe(
        `[API Error: ${BODYLESS} (request_id: ${REQUEST_ID})]`,
      );
    });

    it('walks error.cause to recover an id from a wrapped gateway error', () => {
      const error = new Error(BODYLESS, {
        cause: Object.assign(new Error('inner'), {
          headers: { 'x-request-id': REQUEST_ID },
        }),
      });

      expect(parseAndFormatApiError(error)).toBe(
        `[API Error: ${BODYLESS} (cause: inner) (request_id: ${REQUEST_ID})]`,
      );
    });

    it('recovers a request id from a JSON payload embedded in the message', () => {
      // The rate-limit diagnostics already parse a provider id out of a JSON
      // body in the message; the user-facing line should see the same id.
      // （レート制限の診断処理はすでにメッセージ中の JSON 本文からプロバイダーの ID を取り出しているので、
      // ユーザー向けの行でも同じ ID が見えるべき。）
      const error = Object.assign(
        new Error(
          `stream failed: {"error":{"message":"bad"},"requestId":"${REQUEST_ID}"}`,
        ),
        { status: 400 },
      );

      expect(parseAndFormatApiError(error)).toBe(
        `[API Error: stream failed: {"error":{"message":"bad"},"requestId":"${REQUEST_ID}"} (request_id: ${REQUEST_ID})]`,
      );
    });

    it('omits the suffix when no request id is available', () => {
      const error: StructuredError = { message: BODYLESS, status: 400 };

      expect(parseAndFormatApiError(error)).toBe(`[API Error: ${BODYLESS}]`);
      expect(parseAndFormatApiError(new Error(BODYLESS))).toBe(
        `[API Error: ${BODYLESS}]`,
      );
    });

    it.each(['', '   '])(
      'treats a blank request id as absent (%j)',
      (requestId) => {
        // The openai SDK stamps requestID from headers.get('x-request-id'),
        // which is '' for a present-but-empty header; that must not render
        // an empty "(request_id: )" suffix.
        // （openai SDK は headers.get('x-request-id') から requestID を設定するが、ヘッダーが存在して
        // 値が空なら '' になる。その場合に空の「(request_id: )」を表示してはならない。）
        const error: StructuredError = {
          message: BODYLESS,
          status: 400,
          requestId,
        };

        expect(parseAndFormatApiError(error)).toBe(`[API Error: ${BODYLESS}]`);
      },
    );

    it('drops a request id carrying control or escape characters', () => {
      // A hostile gateway could answer a bodyless 400 with a request_id full
      // of ANSI/OSC sequences; the id goes verbatim onto a terminal-bound
      // line, so anything outside the token allowlist is dropped, not
      // sanitized.
      // （悪意のあるゲートウェイが、本文なしの 400 に ANSI/OSC エスケープシーケンスだらけの request_id を
      // 付けて返してくる可能性がある。ID はそのまま端末に出力される行に載るので、許可リスト（allowlist）の
      // 文字以外を含む ID は無害化（sanitize）するのではなく丸ごと捨てる。）
      // 【補足】例の '\u001b[2J' は画面消去、'\u001b]0;...\u0007' は端末タイトル変更の制御シーケンス。
      const error: StructuredError = {
        message: BODYLESS,
        status: 400,
        requestId: '\u001b[2J\u001b[H\u001b]0;pwned\u0007x',
      };

      const result = parseAndFormatApiError(error);

      expect(result).toBe(`[API Error: ${BODYLESS}]`);
      expect(result).not.toContain('\u001b');
      expect(result).not.toContain('\u0007');
    });

    it('drops an escape-laden id even when the message embeds its JSON-escaped form', () => {
      // ResponsesHttpError shape: JSON.parse turned `\u001b` into a real ESC
      // in .requestId, while JSON.stringify re-escaped it inside the message,
      // so the dedup guard can never match — the allowlist is what keeps the
      // raw bytes off the line.
      // （ResponsesHttpError の形: JSON.parse によって .requestId 内の `\u001b` は本物の ESC 文字になる一方、
      // メッセージ内では JSON.stringify が再びエスケープしているので、重複防止のチェックは決して一致しない。
      // 生の制御バイトを行に出さないようにしているのは許可リストの方である。）
      const error = Object.assign(
        new Error(
          `Responses API error 400: ${JSON.stringify({ request_id: '\u001b[2J' })}`,
        ),
        { status: 400, requestId: '\u001b[2J' },
      );

      const result = parseAndFormatApiError(error);

      expect(result).not.toContain('\u001b');
    });

    it('keeps the 429 quota guidance after the request id', () => {
      const error: StructuredError = {
        message: 'Rate limit exceeded',
        status: 429,
        requestId: REQUEST_ID,
      };

      const result = parseAndFormatApiError(error, AuthType.USE_VERTEX_AI);

      expect(result).toContain(
        `[API Error: Rate limit exceeded (request_id: ${REQUEST_ID})]`,
      );
      expect(result).toContain(vertexMessage);
    });

    it('does not re-wrap a line that already carries a request id', () => {
      const formatted = `[API Error: ${BODYLESS} (request_id: ${REQUEST_ID})]`;

      expect(parseAndFormatApiError(formatted)).toBe(formatted);
      expect(parseAndFormatApiError({ message: formatted, status: 400 })).toBe(
        formatted,
      );
    });

    it('does not append the suffix when the message already embeds the id (ResponsesHttpError opaque body)', () => {
      // ResponsesHttpError appends " (request_id: …)" to its own message on
      // the opaque-body path and also exposes `.requestId`; the formatter
      // must not print the same id twice.
      // （ResponsesHttpError は本文が解釈できない経路で自分のメッセージに " (request_id: …)" を付け、
      // さらに `.requestId` も公開している。整形処理は同じ ID を 2 回表示してはならない。）
      const message = `Responses API error 404: <body excerpt> (request_id: ${REQUEST_ID})`;
      const error = Object.assign(new Error(message), {
        status: 404,
        requestId: REQUEST_ID,
      });

      expect(parseAndFormatApiError(error)).toBe(`[API Error: ${message}]`);
    });

    it('does not append the suffix when the JSON diagnostic excerpt already contains the id', () => {
      // When the Responses body parses, the excerpt is a JSON diagnostic that
      // already carries "request_id":"X"; appending the suffix repeats it.
      // （Responses の本文が解釈できた場合、抜粋はすでに "request_id":"X" を含む JSON 診断情報になっており、
      // 末尾に付け足すと重複する。）
      const message = `Responses API error 400: {"error":{"message":"bad request"},"request_id":"${REQUEST_ID}"}`;
      const error = Object.assign(new Error(message), {
        status: 400,
        requestId: REQUEST_ID,
      });

      // The id is embedded in a JSON body inside the message, not as the
      // "(request_id: X)" suffix, so the suffix would duplicate it.
      // （ID は「(request_id: X)」という末尾形式ではなくメッセージ内の JSON 本文に埋め込まれているが、
      // それでも末尾に付けると重複になる。）
      const result = parseAndFormatApiError(error);
      expect(result).toBe(`[API Error: ${message}]`);
    });

    it('still appends the suffix when the message merely contains the id as a substring', () => {
      // "400" is a substring of the bodyless-400 message itself; a bare
      // includes() dedup guard would read that as "already embedded" and
      // silently drop the one thing this formatter exists to add.
      // （"400" は本文なし 400 のメッセージ自体の部分文字列である。単純な includes() による重複チェックだと
      // これを「埋め込み済み」と誤認し、この整形処理が付け足すために存在する唯一の情報を黙って落としてしまう。）
      const error: StructuredError = {
        message: BODYLESS,
        status: 400,
        requestId: '400',
      };

      expect(parseAndFormatApiError(error)).toBe(
        `[API Error: ${BODYLESS} (request_id: 400)]`,
      );
    });

    it('bounds an over-long provider-supplied request id', () => {
      // Positionally distinct input so the assertion pins HOW the id is
      // bounded (first 128 chars), not merely THAT something bounded it.
      // （位置ごとに異なる文字の入力を使うことで、「何らかの形で切り詰めた」ことだけでなく
      // 「どう切り詰めたか（先頭 128 文字）」までアサーションで固定する。）
      const long = 'ABCDEFGHIJ'.repeat(50); // 500 chars （500 文字）
      const error: StructuredError = {
        message: BODYLESS,
        status: 400,
        requestId: long,
      };

      expect(parseAndFormatApiError(error)).toBe(
        `[API Error: ${BODYLESS} (request_id: ${long.substring(0, 128)})]`,
      );
    });
  });
});
