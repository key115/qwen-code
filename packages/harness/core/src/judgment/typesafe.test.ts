/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { withHttpServer } from '../test-utils/http-server.js';
import { JudgmentInputTooLongError } from './types.js';
import { TypeSafeJudge } from './typesafe.js';
import { customProviderRequest } from '../provider/custom/request.js';

// 【補足】このファイルの役割: judgment/typesafe.ts の TypeSafeJudge（外部の判定 API「TypeSafe」に
// 質問を投げて確率付きの回答を受け取るクライアント）の単体テスト。
// TypeSafeJudge は自動許可モードの分類器（permissions/permission-modes/auto/auto-classifier.ts）が
// 「このツール実行を自動で許可してよいか」を判定するために使う。
// 検証の観点:
//   - HTTP の送信内容（URL・本文・認証ヘッダー）と応答の変換
//   - コンテキスト超過エラー（JudgmentInputTooLongError）の判別
//   - 再試行の有無と回数（一時的エラーのみ・最大 3 回・認証エラーは再試行しない）
//   - 不正な応答の拒否、中断（AbortSignal）の伝播
// 多くのテストは送信関数（transport）をモックに差し替え、実ネットワークを使わずに挙動を確認する。

// 【補足】共通のテスト用設定・リクエスト・正常応答。`as const` はリテラル型として固定し
// 読み取り専用にする TypeScript の指定（Java の final より強く、値そのものが型になる）。
// 'noul' は 0〜1 の確率で真偽を答える質問タイプ。
const settings = {
  backend: 'typesafe',
  model: 'jev-latest',
  baseUrl: 'https://api.typesafe.ai/',
  apiKey: 'test-key',
} as const;
const request = {
  state: { message: 'hello' },
  questions: { ok: { type: 'noul', instructions: 'Is it a greeting?' } },
} as const;
const result = {
  model: 'jev-version',
  answers: { ok: { type: 'noul', noul: 0.9 } },
  usage: { input_tokens: 10, output_tokens: 2 },
};
// 【補足】customProviderRequest と同じシグネチャのモック関数を作るヘルパー。
// テストごとに mockResolvedValue 等で返す Response を決める。
const send = () => vi.fn<typeof customProviderRequest>();

describe('TypeSafe judgment', () => {
  // 【補足】唯一モックを使わず、ローカルに立てた本物の HTTP サーバー（withHttpServer）と
  // 本物の送信関数 customProviderRequest で通信するテスト。確認内容:
  //   - パスが /v1/systemone、本文がリクエスト + model、Authorization が Bearer <apiKey>
  //   - CLI 自身を識別する cosy-* ヘッダー（クライアント種別・バージョン・OS）を外部サービスへ送らない
  //     （第三者の判定サービスに不要な環境情報を漏らさないため）
  it('uses the real HTTP contract without forwarding CLI identity headers', async () => {
    let body = '';
    let url: string | undefined;
    let headers: import('node:http').IncomingHttpHeaders = {};
    await withHttpServer(
      async (incoming, response) => {
        url = incoming.url;
        headers = incoming.headers;
        for await (const chunk of incoming) body += chunk;
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify(result));
      },
      async (baseUrl) => {
        const actual = await new TypeSafeJudge({ ...settings, baseUrl }, customProviderRequest).judge(
          request,
        );
        expect(actual.answers.ok.noul).toBe(0.9);
      },
    );
    expect(url).toBe('/v1/systemone');
    expect(JSON.parse(body)).toEqual({ ...request, model: 'jev-latest' });
    expect(headers['authorization']).toBe('Bearer test-key');
    expect(headers['cosy-clienttype']).toBeUndefined();
    expect(headers['cosy-version']).toBeUndefined();
    expect(headers['cosy-machineos']).toBeUndefined();
  });
  // 【補足】送信関数に渡す引数（URL・POST・AbortSignal・JSON 本文・認証ヘッダー・タイムアウト 10 秒）と、
  // 応答の snake_case の usage（input_tokens）が camelCase（inputTokens）に変換されること、
  // 追跡用の requestId が付与されることを確認する。
  it('sends the native protocol through the shared request layer and maps usage', async () => {
    const transport = send().mockResolvedValue(Response.json(result));
    const signal = new AbortController().signal;
    const actual = await new TypeSafeJudge(settings, transport).judge(request, {
      signal,
    });
    expect(transport).toHaveBeenCalledWith(
      'https://api.typesafe.ai/v1/systemone',
      expect.objectContaining({
        method: 'POST',
        signal,
        body: JSON.stringify({
          state: request.state,
          model: settings.model,
          questions: request.questions,
        }),
        headers: expect.objectContaining({ Authorization: 'Bearer test-key' }),
      }),
      expect.objectContaining({ requestTimeoutMs: 10000 }),
    );
    expect(actual).toMatchObject({
      model: 'jev-version',
      answers: result.answers,
      requestId: expect.any(String),
      usage: { inputTokens: 10, outputTokens: 2 },
    });
  });
  // 【補足】TypeSafe 固有の「入力が長すぎる」エラー（HTTP 400 + error_type: max_tokens_exceeded）を
  // JudgmentInputTooLongError に変換し、再試行しない（同じ入力では何度送っても失敗する）ことを確認する。
  // 呼び出し側はこの型を見て入力を縮めるなどの対処ができる。
  it('recognizes the real TypeSafe token-limit error without retrying', async () => {
    const transport = send().mockResolvedValue(
      Response.json(
        { detail: { error_type: 'max_tokens_exceeded' } },
        { status: 400 },
      ),
    );
    await expect(
      new TypeSafeJudge(settings, transport).judge(request),
    ).rejects.toBeInstanceOf(JudgmentInputTooLongError);
    expect(transport).toHaveBeenCalledOnce();
  });
  // 【補足】it.each は同じテストを複数データで繰り返す（JUnit の @ParameterizedTest 相当）。
  // ステータスが 400 でない・error_type が違う・形式が違う場合は、コンテキスト超過と誤判定せず
  // 汎用の「request failed (HTTP xxx)」エラーになることを確認する。
  it.each([
    { status: 400, body: { detail: { error_type: 'invalid_request' } } },
    { status: 401, body: { detail: { error_type: 'max_tokens_exceeded' } } },
    { status: 400, body: { message: 'max_tokens_exceeded' } },
  ])(
    'does not confuse unrelated errors with context overflow: $status $body',
    async ({ status, body }) => {
      const transport = send().mockResolvedValue(
        Response.json(body, { status }),
      );
      const error = await new TypeSafeJudge(settings, transport)
        .judge(request)
        .catch((e) => e);
      expect(error).not.toBeInstanceOf(JudgmentInputTooLongError);
      expect(error.message).toBe(
        `TypeSafe judgment request failed (HTTP ${status})`,
      );
    },
  );
  // 【補足】503 のような一時的エラーは再試行するが、上限（合計 3 回）で打ち切ることを確認する。
  // retry-after: 0 を返してテストが待ち時間で遅くならないようにしている。
  it('retries transient HTTP failures within the bound', async () => {
    const transport = send().mockImplementation(
      async () =>
        new Response('', { status: 503, headers: { 'retry-after': '0' } }),
    );
    await expect(
      new TypeSafeJudge(settings, transport).judge(request),
    ).rejects.toThrow('503');
    expect(transport).toHaveBeenCalledTimes(3);
  });
  // 【補足】sideEffectFree（副作用なし）モードでは 503 でも再試行せず 1 回だけ送り、
  // 送信関数にも singleAttempt: true を渡すことを確認する。エラーには requestId と httpStatus が付く。
  // 【推測】「endpoint observation」は送信層側の再試行・計測などを指していると思われる。
  it('uses one request without endpoint observation in side-effect-free mode', async () => {
    const transport = send().mockResolvedValue(
      new Response('', { status: 503 }),
    );

    const error = await new TypeSafeJudge(settings, transport)
      .judge(request, { sideEffectFree: true })
      .catch((failure) => failure);

    expect(error).toMatchObject({
      message: 'TypeSafe judgment request failed (HTTP 503)',
      requestId: expect.any(String),
      httpStatus: 503,
    });
    expect(transport).toHaveBeenCalledOnce();
    expect(transport.mock.calls[0][2]).toMatchObject({
      singleAttempt: true,
    });
  });
  // 【補足】401（認証エラー）は再試行しても直らないので 1 回で失敗させる。
  // また応答本文（'sensitive upstream text'）を例外メッセージに含めず、機微情報がログ等に漏れないことを意図している。
  it('does not retry authorization errors or disclose the response body', async () => {
    const transport = send().mockResolvedValue(
      new Response('sensitive upstream text', { status: 401 }),
    );
    const outcome = new TypeSafeJudge(settings, transport).judge(request);
    await expect(outcome).rejects.toThrow('HTTP 401');
    expect(transport).toHaveBeenCalledOnce();
  });
  // 【補足】応答の検証（validation.ts）のテスト。次の 3 パターンをすべてエラーにすることを確認する:
  //   1. 質問 ok への回答が無い  2. 質問タイプ（noul）と回答タイプ（choice）が食い違う
  //   3. 確率が 0〜1 の範囲外（noul: 2）
  // 形式の誤りは再試行しても直らないため送信は 1 回だけ、エラーには requestId を付ける。
  it.each([
    { ...result, answers: {} },
    {
      ...result,
      answers: {
        ok: {
          type: 'choice',
          choice: 'x',
          probabilities: { x: 1 },
          confidence: 1,
        },
      },
    },
    { ...result, answers: { ok: { type: 'noul', noul: 2 } } },
  ])('rejects missing, mismatched and malformed answers', async (data) => {
    const transport = send().mockResolvedValue(Response.json(data));
    const error = await new TypeSafeJudge(settings, transport)
      .judge(request)
      .catch((failure) => failure);
    expect(error).toMatchObject({ requestId: expect.any(String) });
    expect(transport).toHaveBeenCalledOnce();
  });
  // 【補足】score タイプの回答で、スコアが整数でなく小数（0.25）でも受け入れることを確認する。
  it('accepts a fractional native score', async () => {
    const transport = send().mockResolvedValue(
      Response.json({
        ...result,
        answers: {
          score: {
            type: 'score',
            score: 0.25,
            probabilities: { '0': 0.75, '1': 0.25 },
            confidence: 0.2,
          },
        },
      }),
    );
    const actual = await new TypeSafeJudge(settings, transport).judge({
      state: '',
      questions: {
        score: { type: 'score', instructions: '', criteria: ['low', 'high'] },
      },
    });
    expect(actual.answers.score.score).toBe(0.25);
  });
  // 【補足】既に中断済みの AbortSignal を渡すと、送信せずに中断理由（'cancelled'）で reject することを確認する。
  // ユーザーが操作をキャンセルしたのに判定 API を呼び続けないため。
  it('propagates cancellation without another request', async () => {
    const transport = send();
    await expect(
      new TypeSafeJudge(settings, transport).judge(request, {
        signal: AbortSignal.abort(new Error('cancelled')),
      }),
    ).rejects.toThrow('cancelled');
    expect(transport).not.toHaveBeenCalled();
  });
});
