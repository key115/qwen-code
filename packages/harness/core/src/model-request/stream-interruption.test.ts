/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: model-request/stream-interruption.ts のテスト。
// LLM の応答ストリーム（SSE などで少しずつ届く応答）が途中で途切れたとき、
//   - isResumableStreamFailure:   受信中の通信障害（接続切断・読み取りタイムアウト）か
//   - isContinuableStreamFailure: 「続きから再試行」してよい一時的な障害か
//   - describeStreamInterruption: モデルに渡す理由文（機密を含まない定型文）
// を正しく判定・生成できるかを検証する。core/model-request-execution.ts が再試行の可否判断に使うため、
// 判定を誤ると「認証エラーなのに何度も再試行する」「一時障害なのに会話が止まる」といった問題になる。
// 共通の考え方: 明示的な HTTP エラーや意味の分類されたエラーは、cause にソケットエラーがあっても「再開不可」を優先する。
import { describe, expect, it } from 'vitest';
import {
  ModelInferenceError,
  classifyClientError,
} from '../provider/modelInferenceError.js';
import { ClientError, INCOMPLETE_STREAM_CODE } from '../client/clientError.js';
import { ProtocolLimitError } from '../utils/protocol-limits.js';
import {
  describeStreamInterruption,
  isContinuableStreamFailure,
  isResumableStreamFailure,
} from './stream-interruption.js';

// 【補足】isResumableStreamFailure: 「ローカルで受信が中断された」ことだけを再開可能とする判定。
describe('isResumableStreamFailure', () => {
  // 【補足】auth/quota_exhausted/server/unknown に分類済みの推論エラーは再開不可。
  // network 分類でも、cause にソケットのエラーコード（ECONNRESET）があって初めて再開可能になる。
  it('resumes only transport interruptions, not classified inference failures', () => {
    const classified: Array<['auth' | 'quota_exhausted' | 'server' | 'unknown']> = [
      ['auth'],
      ['quota_exhausted'],
      ['server'],
      ['unknown'],
    ];
    for (const [kind] of classified) {
      const error = new ModelInferenceError('failed', {
        kind,
        phase: 'after_output',
      });
      expect(isResumableStreamFailure(error)).toBe(false);
    }
    // network 分类只是不排除；仍要底层 socket code 才能证明是接收中断。
    // network という分類は「除外しない」だけ。受信中断と証明するには、下層のソケットのエラーコードがさらに必要。
    const network = new ModelInferenceError('read failed', {
      kind: 'network',
      phase: 'after_output',
      cause: { code: 'ECONNRESET' },
    });
    expect(isResumableStreamFailure(network)).toBe(true);
  });

  // 【補足】サーバーが返したエラー本文（qoderApiError）の code が偶然 ECONNRESET 等でも、それは 403 の認証エラーであって
  // ローカルの通信切断ではないので再開しない（サーバー側の文字列でローカル障害を装えないことの確認）。
  it.each(['ECONNRESET', 'UND_ERR_SOCKET'])(
    'does not treat a server error body mimicking %s as a local interruption',
    (code) => {
      const error = new ModelInferenceError('rejected secret-key', {
        kind: 'auth',
        phase: 'after_output',
        status: 403,
        code,
        qoderApiError: {
          source: 'qoder_api',
          status_code: 403,
          code,
          message: 'rejected [REDACTED]',
        },
      });
      expect(isResumableStreamFailure(error)).toBe(false);
    },
  );
  // 【補足】明示的な失敗（HTTP 403 など）が、外側・内側どちらのラッパー（cause チェーン）にあっても再開不可が優先されること。
  // 3 番目は httpStatus=200 でも status=403 がある場合で、どれか 1 つでも失敗ステータスがあれば不可。
  it.each([
    { status: 403, code: 'ECONNRESET' },
    { httpStatus: 403, phase: 'stream_idle' },
    { httpStatus: 200, status: 403, code: 'ECONNRESET' },
  ])('preserves explicit failures through wrappers: %j', (failure) => {
    const socket = { code: 'ECONNRESET' };
    expect(isResumableStreamFailure({ ...failure, cause: socket })).toBe(false);
    expect(isResumableStreamFailure({ ...socket, cause: failure })).toBe(false);
  });

  // 【補足】ソケット切断・読み取りタイムアウト・ストリーム無応答（stream_idle）は、Error の cause に包まれていても再開可能と判定される。
  it.each([
    { code: 'ECONNRESET' },
    { code: 'EPIPE' },
    { code: 'UND_ERR_SOCKET' },
    { code: 'UND_ERR_BODY_TIMEOUT' },
    { phase: 'stream_idle' },
  ])('preserves local interruption recovery through a cause: %j', (cause) => {
    expect(isResumableStreamFailure(new Error('read failed', { cause }))).toBe(
      true,
    );
  });

  // 【補足】自分自身を cause に持つ循環参照で無限ループせず、無関係なエラーや null は再開不可。
  it('terminates cyclic causes and does not resume unrelated errors', () => {
    const error = Object.assign(new Error('unrelated'), { cause: {} });
    error.cause = error;
    expect(isResumableStreamFailure(error)).toBe(false);
    expect(isResumableStreamFailure(null)).toBe(false);
  });
});

// 【補足】isContinuableStreamFailure(error, retryFetchErrors): 途切れた応答を続きとして再試行してよいかの判定。
// retryFetchErrors はユーザー設定で、通信系エラーの再試行を許すかどうか。
describe('isContinuableStreamFailure', () => {
  // 【補足】受信の中断（ストリームが完了前に終了・ソケット切断・タイムアウト）は、retryFetchErrors 設定が true のときだけ続行可能。
  it.each([
    { code: INCOMPLETE_STREAM_CODE },
    { code: 'ECONNRESET' },
    { code: 'UND_ERR_SOCKET' },
    { code: 'UND_ERR_BODY_TIMEOUT' },
    { phase: 'stream_idle' },
  ])('gates receiving interruptions with retryFetchErrors: %j', (cause) => {
    const error = new ModelInferenceError('interrupted', {
      kind: 'network',
      phase: 'after_output',
      cause,
    });
    expect(isContinuableStreamFailure(error, true)).toBe(true);
    expect(isContinuableStreamFailure(error, false)).toBe(false);
  });

  // 【補足】ストリーム途中終了（EOF）の印があっても、明示的な失敗（HTTP ステータスや auth/protocol 分類）があれば続行しない。
  it.each([
    { status: 403 },
    { httpStatus: 503 },
    { statusCode: 401 },
    { kind: 'auth' },
    { kind: 'protocol' },
  ])('does not let EOF override an explicit failure: %j', (failure) => {
    const eof = { code: INCOMPLETE_STREAM_CODE };
    expect(isContinuableStreamFailure({ ...eof, cause: failure }, true)).toBe(
      false,
    );
    expect(isContinuableStreamFailure({ ...failure, cause: eof }, true)).toBe(
      false,
    );
  });

  // 【補足】出力開始後（after_output）の server / rate_limited エラーは「一時的」とみなし、retryFetchErrors 設定に関係なく続行する
  // （ラッパーに包まれていても同じ）。ただし出力前（before_output）の失敗は「続き」の対象が無いので続行しない。
  it.each(['server', 'rate_limited'] as const)(
    'continues classified %s failures independently of retryFetchErrors',
    (kind) => {
      const error = new ModelInferenceError('transient', {
        kind,
        phase: 'after_output',
        status: kind === 'server' ? 503 : 429,
      });
      expect(isContinuableStreamFailure(error, true)).toBe(true);
      expect(isContinuableStreamFailure(error, false)).toBe(true);
      expect(
        isContinuableStreamFailure(
          new Error('wrapper', { cause: error }),
          false,
        ),
      ).toBe(true);
      const before = new ModelInferenceError('transient', {
        kind,
        phase: 'before_output',
      });
      expect(isContinuableStreamFailure(before, true)).toBe(false);
    },
  );

  // 【補足】ゲートウェイが上流の過負荷を HTTP 400 に包んで返すケース。プロバイダー側の分類（classifyClientError）で
  // overloaded_error は server（一時的）とされるので続行し、理由文は「上流サービスが一時的に利用不可」になる。
  // 一方 invalid_request_error は invalid_request に分類され、続行しない。
  it('follows the Provider classification of an upstream overload wrapped as HTTP 400', () => {
    const toFailure = (responseBody: string) => {
      const cause = new ClientError('failed', {
        statusCode: 400,
        responseBody,
      });
      const detail = classifyClientError(cause);
      return new ModelInferenceError(detail.message ?? cause.message, {
        ...detail,
        phase: 'after_output',
        cause,
      });
    };
    const overloaded = toFailure('{"error":{"code":"overloaded_error"}}');
    expect(overloaded).toMatchObject({ kind: 'server', status: 400 });
    expect(isContinuableStreamFailure(overloaded, true)).toBe(true);
    expect(isContinuableStreamFailure(overloaded, false)).toBe(true);
    expect(describeStreamInterruption(overloaded)).toBe(
      'the upstream service was temporarily unavailable',
    );

    const invalid = toFailure('{"error":{"code":"invalid_request_error"}}');
    expect(invalid.kind).toBe('invalid_request');
    expect(isContinuableStreamFailure(invalid, true)).toBe(false);
  });

  // 【補足】分類が server（一時的）でも、401/402/403/404/413 のように意味が明確な 4xx は終端エラーとして続行しない。
  it.each([401, 402, 403, 404, 413])(
    'keeps HTTP %s terminal under a transient classification',
    (status) => {
      const error = new ModelInferenceError('transient', {
        kind: 'server',
        phase: 'after_output',
        status,
      });
      expect(isContinuableStreamFailure(error, true)).toBe(false);
    },
  );

  // 【補足】終端（再試行しても直らない）分類のエラーは、cause にソケットエラーがあっても、外側を server で包まれても続行しない。
  it.each([
    'auth',
    'quota_exhausted',
    'invalid_request',
    'prompt_too_long',
    'model_not_found',
    'protocol',
    'unknown',
  ] as const)(
    'does not continue terminal %s failures with a socket cause',
    (kind) => {
      const error = new ModelInferenceError('terminal', {
        kind,
        phase: 'after_output',
        cause: { code: 'ECONNRESET' },
      });
      expect(isContinuableStreamFailure(error, true)).toBe(false);
      expect(
        isContinuableStreamFailure(
          new ModelInferenceError('wrapper', {
            kind: 'server',
            phase: 'after_output',
            cause: error,
          }),
          true,
        ),
      ).toBe(false);
    },
  );

  // 【補足】外側が一時的（server）でも、内側の原因が終端的なら続行しない:
  // TLS 証明書エラー、中断（AbortError）、401、プロバイダーがリトライ不可（retryable: false）と明示したもの。
  it.each([
    { code: 'CERT_HAS_EXPIRED' },
    { code: 'ERR_TLS_CERT_ALTNAME_INVALID' },
    { name: 'AbortError' },
    { statusCode: 401 },
    { providerError: { retryable: false } },
  ])(
    'does not continue a transient wrapper over a terminal cause: %j',
    (cause) => {
      expect(
        isContinuableStreamFailure(
          new ModelInferenceError('transient', {
            kind: 'server',
            phase: 'after_output',
            cause,
          }),
          true,
        ),
      ).toBe(false);
    },
  );

  // 【補足】SSE イベントのサイズ上限超過（ProtocolLimitError）は、再試行しても同じ結果になるため続行しない。
  it('does not continue protocol limits wrapped in a transient failure', () => {
    const cause = new ProtocolLimitError('too large', 'sse_event', 100, 101);
    expect(
      isContinuableStreamFailure(
        new ModelInferenceError('transient', {
          kind: 'server',
          phase: 'after_output',
          cause,
        }),
        true,
      ),
    ).toBe(false);
  });

  // 【補足】循環参照の cause で無限ループせず、無関係なエラーや null は続行不可。
  it('terminates cycles and rejects unrelated errors', () => {
    const error = Object.assign(new Error('unrelated'), { cause: {} });
    error.cause = error;
    expect(isContinuableStreamFailure(error, true)).toBe(false);
    expect(isContinuableStreamFailure(null, true)).toBe(false);
  });
});

// 【補足】describeStreamInterruption: モデル向けの中断リマインダーに載せる理由文の生成。
// エラーメッセージ（URL やトークンを含み得る）は使わず、エラーコード・フェーズ・ステータスから定型文を選ぶので、
// 'secret' を含む URL がメッセージにあっても理由文には出ないことを各ケースで確認する。%o はオブジェクト表示のプレースホルダー。
describe('describeStreamInterruption', () => {
  it.each([
    [
      Object.assign(new Error('other side closed https://host/secret?k=v'), {
        code: 'UND_ERR_SOCKET',
      }),
      'the upstream connection was closed',
    ],
    [{ phase: 'stream_idle', code: 'ETIMEDOUT' }, 'the response read timed out'],
    [{ code: 'UND_ERR_BODY_TIMEOUT' }, 'the response read timed out'],
    [
      { code: INCOMPLETE_STREAM_CODE },
      'the response stream ended before completion',
    ],
    [
      new ModelInferenceError('upstream', {
        kind: 'server',
        phase: 'after_output',
      }),
      'the upstream service was temporarily unavailable',
    ],
    [
      new ModelInferenceError('limited', {
        kind: 'rate_limited',
        phase: 'after_output',
      }),
      'the upstream service was temporarily rate limited',
    ],
    [{ status: 503 }, 'the upstream service was temporarily unavailable'],
    [{ status: 429 }, 'the upstream service was temporarily rate limited'],
    [new Error('x'), 'a transient request failure occurred'],
  ])('describes %o without leaking details', (error, expected) => {
    const description = describeStreamInterruption(error);
    expect(description).toBe(expected);
    expect(description).not.toContain('secret');
  });
});
