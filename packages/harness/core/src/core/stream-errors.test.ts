/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: classifyStopFailureError()（core/stream-errors.ts）の単体テスト。
// モデル要求が失敗したときのエラーを、リトライ通知や StopFailure フック（ユーザー定義の停止時フック）向けの
// 分類（invalid_request / rate_limit / authentication_failed など）に振り分けるロジックを検証する。
// 特に「構造化された情報（code / status / 業務コード qoderApiError）をメッセージ文字列より優先する」ことが重要。
import { describe, expect, it } from 'vitest';
import { classifyStopFailureError } from './stream-errors.js';
import { EMPTY_ASSISTANT_COMPLETION_CODE } from '../model-request/empty-assistant-completion.js';

describe('classifyStopFailureError', () => {
  // 【補足】内部で付ける既知のエラーコード（壊れた tool_use、その再試行上限超過、圧縮後もコンテキスト上限超過）は
  // すべて「不正なリクエスト」扱いになることを確認する。
  it.each([
    'MALFORMED_TOOL_USE',
    'MALFORMED_TOOL_USE_EXHAUSTED',
    'POST_COMPACT_CONTEXT_LIMIT',
  ])('classifies %s as an invalid request', (code) => {
    const err = Object.assign(new Error('malformed tool use'), { code });
    expect(classifyStopFailureError(err)).toBe('invalid_request');
  });

  // 【補足】モデルが中身のない応答（空のアシスタント応答）を返した場合は、通信障害とは別の empty_response に分類される。
  it('classifies a semantic-empty assistant completion separately from transport failures', () => {
    const err = Object.assign(new Error('model produced no answer'), {
      code: EMPTY_ASSISTANT_COMPLETION_CODE,
    });

    expect(classifyStopFailureError(err)).toBe('empty_response');
  });

  // 【補足】プロバイダーが付ける構造化フィールド（code / status / name）からの分類表。
  // 例: status 529 → overloaded、ModelNotFoundError(404) → model_not_found、403 → authentication_failed。
  // `as const` は配列要素をリテラル型のタプルとして固定し、it.each の引数型を正確にするための指定。
  it.each([
    ['oauth_org_not_allowed', { code: 'oauth_org_not_allowed' }],
    ['overloaded', { code: 'overloaded', status: 529 }],
    ['model_not_found', { name: 'ModelNotFoundError', code: 404 }],
    ['rate_limit', { code: 'rate_limit_error', status: 429 }],
    ['authentication_failed', { code: 'authentication_error', status: 401 }],
    ['authentication_failed', { status: 403 }],
    ['billing_error', { code: 'billing_error', status: 402 }],
    ['max_output_tokens', { code: 'max_output_tokens' }],
    ['invalid_request', { code: 'invalid_request_error', status: 400 }],
    ['server_error', { code: 'server_error', status: 503 }],
  ] as const)(
    'classifies structured provider failures as %s',
    (expected, fields) => {
      const err = Object.assign(new Error('provider request failed'), fields);
      expect(classifyStopFailureError(err)).toBe(expected);
    },
  );

  // 【補足】529（過負荷）は 5xx だが、汎用の server_error より先に overloaded と判定されることを確認する。
  it('classifies HTTP 529 as overloaded before generic server errors', () => {
    const err = Object.assign(new Error('request failed'), { status: 529 });
    expect(classifyStopFailureError(err)).toBe('overloaded');
  });

  // 【補足】どの分類にも当たらなければ unknown になる。
  it('returns unknown when no supported category matches', () => {
    expect(classifyStopFailureError(new Error('socket closed'))).toBe(
      'unknown',
    );
  });
  // 【補足】訳: 構造化されたステータス %s は、内側のエラーメッセージ文字列で上書きされない。
  // メッセージに '401' '429' 'overloaded' などの紛らわしい語が含まれていても、status の値が優先される。
  it.each([
    [502, 'server_error'],
    [400, 'invalid_request'],
    [401, 'authentication_failed'],
    [403, 'authentication_failed'],
    [429, 'rate_limit'],
    [529, 'overloaded'],
  ] as const)('结构化状态 %s 不被内层错误文本覆盖', (status, expected) => {
    const err = Object.assign(
      new Error('{"code":401,"message":"authentication 429 overloaded 400"}'),
      {
        status,
        qoderApiError: { code: 'OUTER_BUSINESS_SSE' },
      },
    );
    expect(classifyStopFailureError(err)).toBe(expected);
  });

  // 【補足】訳: 明示的な認証エラー種別（code）は、汎用のサーバーエラー状態（502）より優先される。
  it('明确认证类型优先于通用服务端状态', () => {
    const err = Object.assign(new Error('server error'), {
      code: 'authentication_error',
      status: 502,
    });
    expect(classifyStopFailureError(err)).toBe('authentication_failed');
  });

  // 【補足】訳: ログイン期限切れの業務コード（qoderApiError.code '105'）は、引き続き認証失敗に分類する。
  it('登录过期业务码仍归类为认证失败', () => {
    const err = Object.assign(new Error('expired'), {
      qoderApiError: { code: '105' },
    });
    expect(classifyStopFailureError(err)).toBe('authentication_failed');
  });

  // 【補足】訳: 未知の業務コードのときは、任意の説明文から認証失敗を推測しない。
  // 業務コードという構造化情報がある以上、メッセージ内の '401' に引きずられて誤分類しないため。
  it('未知业务码不从任意说明猜测认证失败', () => {
    const err = Object.assign(new Error('nested 401 authentication'), {
      qoderApiError: { code: 'CUSTOM_ERROR' },
    });
    expect(classifyStopFailureError(err)).toBe('unknown');
  });

  // 【補足】訳: 構造化情報が無いときは、従来のテキストによる分類と互換を保つ（'401' を含めば認証失敗）。
  it('无结构化信息时兼容旧文本分类', () => {
    expect(classifyStopFailureError(new Error('request failed: 401'))).toBe(
      'authentication_failed',
    );
  });
});
