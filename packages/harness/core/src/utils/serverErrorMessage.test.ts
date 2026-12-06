/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { getServerErrorMessage } from './serverErrorMessage.js';
import { normalizeSdkErrorResult } from './errorPresentation.js';
import { buildApiErrorDetails } from '../protocol/provider/qoder-api-error.js';

// 【補足】このファイルの役割: serverErrorMessage.ts の getServerErrorMessage() と、
// それを使う errorPresentation.ts の normalizeSdkErrorResult() のテスト。
// CLI が表示するエラー文（ローカライズ済み）とは別に、サーバーが返した元の説明文を
// SDK の結果オブジェクトの error_message フィールドとして呼び出し元へ伝える仕組み。
//   - 取り出し元: エラー（またはその cause）の qoderApiError.message / providerError.message
//   - 応答 body は使わない（内部診断情報が含まれうるため）
//   - 資格情報（トークン・パスワード・Cookie 等）は伏字化
//   - 中断（AbortError）や取り出せない場合は error_message 自体を付けない
// describe 名の訳: サーバーの元のエラー説明。
describe('服务端原始错误说明', () => {
  // 【補足】テスト名の訳: %s の説明を保持し、表示用のラップで原文を変えない。
  // 前後の空白・改行も含めて原文のまま error_message に入り、normalizeSdkErrorResult を再適用しても
  // 結果が変わらない（冪等）ことも確認する。
  it.each(['qoderApiError', 'providerError'])(
    '保留 %s 说明，展示包装不改变原文',
    (key) => {
      const message =
        '  [quota] 当前模型暂不可用，请切换模型。\nRetry later.  ';
      const error = new Error('Localized CLI text', {
        cause: { [key]: { message } },
      });
      const result = normalizeSdkErrorResult(
        {
          type: 'result',
          subtype: 'error_during_execution',
          is_error: true,
          error_code: 101400,
          errors: ['Localized CLI text'],
        },
        error,
      );
      expect(result).toEqual({
        type: 'result',
        subtype: 'error_during_execution',
        is_error: true,
        error_code: 101400,
        errors: ['Localized CLI text'],
        error_message: message,
      });
      expect(normalizeSdkErrorResult(result)).toEqual(result);
    },
  );

  // 【補足】テスト名の訳: サーバー応答から解析済みの message を取り出し、応答 body は持ち込まない。
  it('提取服务端解析后的 message，不携带响应 body', () => {
    const provider = buildApiErrorDetails({
      statusCode: 400,
      body: JSON.stringify({
        code: 101400,
        message: 'Business rejection',
        diagnostic: 'private detail',
      }),
    });
    expect(getServerErrorMessage({ qoderApiError: provider })).toBe(
      'Business rejection',
    );
  });

  // 【補足】テスト名の訳: 透過的に渡せる構造化された説明が無い場合はフィールドを省略する。
  // ローカルのエラー文（パスなどを含みうる）、空文字・空白のみ・非文字列の message、body だけ、の各ケース。
  it.each([
    new Error('local error /private/workspace'),
    { message: 'local error' },
    { qoderApiError: { message: '' } },
    { qoderApiError: { message: '   ' } },
    { qoderApiError: { message: { secret: 'private' } } },
    { qoderApiError: { body: '{"message":"body only"}' } },
  ])('缺少可透传的结构化说明时省略字段：%j', (error) => {
    expect(getServerErrorMessage(error)).toBeUndefined();
    expect(
      normalizeSdkErrorResult(
        {
          type: 'result',
          subtype: 'error_during_execution',
          errors: ['CLI text'],
        },
        error,
      ),
    ).not.toHaveProperty('error_message');
  });

  // 【補足】テスト名の訳: 資格情報は伏字化し、業務上の文言は残す。
  // Bearer トークン、token=、JSON 風の "password"/"passkey"、Cookie ヘッダーといった形式を網羅する。
  it('脱敏凭据，保留业务文字', () => {
    const message =
      'Denied: Bearer example-token; token=private-token; "password":"private-password"; "passkey":"private-passkey"\nCookie: session=private-cookie';
    const actual = getServerErrorMessage({ providerError: { message } });
    expect(actual).toContain('Denied:');
    for (const secret of [
      'example-token',
      'private-token',
      'private-password',
      'private-passkey',
      'private-cookie',
    ]) {
      expect(actual).not.toContain(secret);
    }
  });

  // 【補足】テスト名の訳: キャンセルや循環した cause でも、説明を漏らしたり処理が止まったりしない。
  // cause が自分自身を指す循環構造で無限ループにならないことを確認する。
  it('取消和循环 cause 不泄漏说明或阻塞', () => {
    const error = Object.assign(new Error('Operation aborted'), {
      name: 'AbortError',
      providerError: { message: 'stale failure' },
    });
    expect(getServerErrorMessage(error)).toBeUndefined();
    const cyclic: { cause?: unknown } = {};
    cyclic.cause = cyclic;
    expect(getServerErrorMessage(cyclic)).toBeUndefined();
  });
});

// 【補足】テスト名の訳: JSON 形式の説明は原文を保ち、入れ子のオブジェクトやエンコード済み文字列内の
// 資格情報は再帰的に伏字化する。秘密が無ければ空白も含め原文のまま返す。
it('JSON 说明保持原文，嵌套对象及编码字符串中的凭据递归脱敏', () => {
  const original =
    ' {"code":401, "msg":"令牌已过期或验证不正确", "success":false} ';
  expect(getServerErrorMessage({ providerError: { message: original } })).toBe(
    original,
  );
  const message = JSON.stringify({
    code: 401,
    token: 'private-token',
    nested: [
      { password: 'private-password' },
      JSON.stringify({ refresh_token: 'private-refresh' }),
    ],
  });
  const clean = getServerErrorMessage({ providerError: { message } })!;
  expect(JSON.parse(clean)).toEqual({
    code: 401,
    token: '[redacted]',
    nested: [
      { password: '[redacted]' },
      JSON.stringify({ refresh_token: '[redacted]' }),
    ],
  });
});


// 【補足】テスト名の訳: 複数回 JSON エンコードされた説明でも資格情報を伏字化する。
it('多次 JSON 编码的说明仍脱敏凭据', () => {
  const message = JSON.stringify(JSON.stringify({ token: 'private-token', code: 401 }));
  const clean = getServerErrorMessage({ providerError: { message } })!;
  expect(JSON.parse(JSON.parse(clean))).toEqual({ token: '[redacted]', code: 401 });
});
