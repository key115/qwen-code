/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { ClientError } from '../../clientError.js';
import {
  CustomRequest,
  type CreateCustomRequestOptions,
} from '../../request/customRequest.js';
import { CustomResponse } from '../../response/customResponse.js';
import { ResilienceValve, type StreamTimeouts } from './resilienceValve.js';
import { BaseValve } from './valve.js';

// 【補足】このファイルの役割: resilienceValve.ts の ResilienceValve（パイプライン先頭で、リクエストの種類に応じたプリセットと
// 個別指定・パイプライン単位の設定を合成し、試行回数・各種タイムアウト・冪等性・本文の再送可否を確定させるバルブ）の単体テスト。
// 確定値は後続の RetryValve（再試行するか）と transport/httpTransport.ts（タイムアウト）が読む。
// テストから読み取れるプリセット（単位 ms）:
// - SSE（ストリーミング）: 冪等でない・試行 1 回・接続 3_000・最初のデータまで 60_000
// - 安全な読み取り（GET）: 冪等・試行 3 回・接続 3_000・ヘッダー 30_000・本文アイドル 30_000
// - 単発（POST 等の書き込み）: 冪等でない・ヘッダー 300_000・本文アイドル 60_000
// 優先順位は「リクエストの個別宣言 > パイプラインの予算（StreamTimeouts）> プリセット」。
//
// 【補足】DEFAULT_MAX_RESPONSE_BYTES は応答本文サイズ上限の既定値（256 MiB）。
// PIPELINE_BUDGET はパイプライン所有者が与えるストリーミング用予算の例（最初のデータまで 1 時間、本文アイドル 15 分）。
const DEFAULT_MAX_RESPONSE_BYTES = 256 * 1024 * 1024;
const PIPELINE_BUDGET: StreamTimeouts = {
  firstPayloadTimeoutMs: 3_600_000,
  bodyIdleTimeoutMs: 900_000,
};

/** Records how often the settled contract reaches the send stage. （確定した契約が送信段階に何回到達したかを記録する。） */
class TerminalValve extends BaseValve {
  calls = 0;

  invoke(): Promise<void> {
    this.calls++;
    return Promise.resolve();
  }
}

function declaration(
  overrides: Partial<CreateCustomRequestOptions> = {},
): CustomRequest {
  return new CustomRequest({
    url: 'https://api.example.test/v1/chat',
    method: 'POST',
    headers: {},
    streamResponse: false,
    ...overrides,
  });
}

// 【補足】declaration() は検証対象のリクエスト宣言を作る（既定は非ストリーミングの POST）。
// run() は ResilienceValve → TerminalValve の連鎖に通し、確定後のリクエスト（引数を直接書き換える）と応答を検証できるようにする。
async function run(
  request: CustomRequest,
  streamTimeouts?: StreamTimeouts,
): Promise<{
  response: CustomResponse;
  terminal: TerminalValve;
}> {
  const valve = new ResilienceValve(streamTimeouts);
  const terminal = new TerminalValve();
  valve.setNext(terminal);
  const response = CustomResponse.initial();
  await valve.invoke(request, response);
  return { response, terminal };
}

describe('ResilienceValve', () => {
  // 【補足】ストリーミング宣言には SSE プリセットが適用される。ストリーミングは途中まで受信した後の再送ができないので
  // 冪等でない・試行 1 回となる。確定値は応答（CustomResponse）側にも写される。
  it('settles the SSE preset for a declared stream', async () => {
    const request = declaration({ streamResponse: true });

    const { response } = await run(request);

    expect(request.idempotent).toBe(false);
    expect(request.maxAttempts).toBe(1);
    expect(request.connectTimeoutMs).toBe(3_000);
    expect(request.firstPayloadTimeoutMs).toBe(60_000);
    // SSE 预设不设响应头与 body idle 预算，结算不应凭空补值。
    // SSE プリセットは応答ヘッダーと本文アイドルの予算を設定しないので、確定処理で根拠なく値を補ってはいけない。
    expect(request.responseHeadersTimeoutMs).toBeUndefined();
    expect(request.bodyIdleTimeoutMs).toBeUndefined();
    expect(request.bodyReplayable).toBe(true);
    expect(response.streamResponse).toBe(true);
    expect(response.firstPayloadTimeoutMs).toBe(60_000);
    expect(response.bodyIdleTimeoutMs).toBeUndefined();
  });

  // 【補足】パイプラインの予算が与えられたら SSE プリセットより優先する。応答ヘッダーの期限は最初のデータの期限に揃える。
  it('settles a stream from the pipeline budget, with headers following first payload', async () => {
    const request = declaration({ streamResponse: true });

    const { response } = await run(request, PIPELINE_BUDGET);

    expect(request.firstPayloadTimeoutMs).toBe(3_600_000);
    // 响应头期限不得早于首包预算，否则首包预算永远等不到。
    // 応答ヘッダーの期限は最初のデータ（首包）の予算より早くてはいけない。そうでないと首包の予算まで待つ前に必ず打ち切られる。
    // 【推測】LLM API やゲートウェイによっては最初のトークンが生成されるまで応答ヘッダーを返さないため、両者を揃えている。
    expect(request.responseHeadersTimeoutMs).toBe(3_600_000);
    expect(request.bodyIdleTimeoutMs).toBe(900_000);
    expect(response.firstPayloadTimeoutMs).toBe(3_600_000);
    expect(response.bodyIdleTimeoutMs).toBe(900_000);
  });

  // 【補足】リクエスト個別の宣言はパイプラインの予算より優先する。
  it('lets a stream declaration override the pipeline budget', async () => {
    const request = declaration({
      streamResponse: true,
      firstPayloadTimeoutMs: 20_000,
      responseHeadersTimeoutMs: 5_000,
      bodyIdleTimeoutMs: 4_000,
    });

    await run(request, PIPELINE_BUDGET);

    expect(request.firstPayloadTimeoutMs).toBe(20_000);
    expect(request.responseHeadersTimeoutMs).toBe(5_000);
    expect(request.bodyIdleTimeoutMs).toBe(4_000);
  });

  // 【補足】ヘッダー期限を宣言していない場合は、パイプライン予算ではなく「宣言された」最初のデータの期限（20_000）から導く。
  it('derives stream headers from the declared first payload under a pipeline budget', async () => {
    const request = declaration({
      streamResponse: true,
      firstPayloadTimeoutMs: 20_000,
    });

    await run(request, { firstPayloadTimeoutMs: 3_600_000 });

    expect(request.responseHeadersTimeoutMs).toBe(20_000);
  });

  // 【補足】パイプラインのストリーミング予算は、ストリーミングでない（有限の）応答には適用しない（単発プリセットのまま）。
  it('keeps the pipeline stream budget away from finite responses', async () => {
    const request = declaration({ method: 'POST' });

    await run(request, PIPELINE_BUDGET);

    expect(request.responseHeadersTimeoutMs).toBe(300_000);
    expect(request.bodyIdleTimeoutMs).toBe(60_000);
    expect(request.firstPayloadTimeoutMs).toBeUndefined();
  });

  // 【補足】resetTimeoutOnStreamActivity（データ受信ごとにタイマーをリセットするか）も含め、
  // 宣言なしならパイプラインの既定値を継承し、宣言があれば（false であっても）宣言が勝つことを 2 ケースで確認する。
  it('applies pipeline stream defaults and lets request fields win', async () => {
    const inherited = declaration({ streamResponse: true });
    const { response: inheritedResponse } = await run(inherited, {
      firstPayloadTimeoutMs: 120_000,
      bodyIdleTimeoutMs: 300_000,
      resetTimeoutOnStreamActivity: true,
    });
    expect(inherited.firstPayloadTimeoutMs).toBe(120_000);
    expect(inherited.bodyIdleTimeoutMs).toBe(300_000);
    expect(inherited.resetTimeoutOnStreamActivity).toBe(true);
    expect(inheritedResponse.bodyIdleTimeoutMs).toBe(300_000);

    const overridden = declaration({
      streamResponse: true,
      firstPayloadTimeoutMs: 5_000,
      bodyIdleTimeoutMs: 1_000,
      resetTimeoutOnStreamActivity: false,
    });
    await run(overridden, {
      firstPayloadTimeoutMs: 120_000,
      bodyIdleTimeoutMs: 300_000,
      resetTimeoutOnStreamActivity: true,
    });
    expect(overridden.firstPayloadTimeoutMs).toBe(5_000);
    expect(overridden.bodyIdleTimeoutMs).toBe(1_000);
    expect(overridden.resetTimeoutOnStreamActivity).toBe(false);
  });

  // 【補足】GET は何度送っても副作用が無い（冪等）ので、安全な読み取りプリセットで 3 回まで試行できる。
  it('treats a GET read as idempotent under the safe-read preset', async () => {
    const request = declaration({ method: 'GET' });

    await run(request);

    expect(request.idempotent).toBe(true);
    expect(request.maxAttempts).toBe(3);
    expect(request.connectTimeoutMs).toBe(3_000);
    expect(request.responseHeadersTimeoutMs).toBe(30_000);
    expect(request.bodyIdleTimeoutMs).toBe(30_000);
    expect(request.firstPayloadTimeoutMs).toBeUndefined();
    expect(request.resetTimeoutOnStreamActivity).toBe(false);
  });

  // 【補足】POST は二重送信で副作用が重複しうるので冪等でないとし、単発プリセットを使う。
  it('keeps a write non-idempotent under the unary preset', async () => {
    const request = declaration({ method: 'POST' });

    await run(request);

    expect(request.idempotent).toBe(false);
    expect(request.responseHeadersTimeoutMs).toBe(300_000);
  });

  // 【補足】プリセットの全項目が、リクエスト個別の宣言で上書きできること。
  it('lets every declaration override its preset', async () => {
    const request = declaration({
      method: 'GET',
      idempotent: false,
      maxAttempts: 5,
      connectTimeoutMs: 7_000,
      responseHeadersTimeoutMs: 9_000,
      bodyIdleTimeoutMs: 4_000,
      firstPayloadTimeoutMs: 11_000,
      resetTimeoutOnStreamActivity: true,
    });

    await run(request);

    expect(request.idempotent).toBe(false);
    expect(request.maxAttempts).toBe(5);
    expect(request.connectTimeoutMs).toBe(7_000);
    expect(request.responseHeadersTimeoutMs).toBe(9_000);
    expect(request.bodyIdleTimeoutMs).toBe(4_000);
    expect(request.firstPayloadTimeoutMs).toBe(11_000);
    expect(request.resetTimeoutOnStreamActivity).toBe(true);
  });

  it('accepts a legacy request timeout as the header budget', async () => {
    const request = declaration({ method: 'GET', requestTimeoutMs: 1_234 });

    await run(request);

    // 声明值优先，不再补成 300s 的预设值。
    // 宣言値を優先し、300 秒のプリセット値で補うことはしない。
    // 【補足】旧来の requestTimeoutMs（リクエスト全体のタイムアウト）は、応答ヘッダー期限として扱われる（後方互換）。
    expect(request.responseHeadersTimeoutMs).toBe(1_234);
  });

  // 【補足】応答ヘッダーは接続確立の後にしか届かないので、ヘッダー期限が接続期限より短いと矛盾する。
  // 接続期限（400_000）がプリセットのヘッダー期限（30_000）を超える場合は、ヘッダー期限を接続期限まで引き上げる。
  it('never settles a header budget below its connect budget', async () => {
    const request = declaration({ method: 'GET', connectTimeoutMs: 400_000 });

    await run(request);

    expect(request.responseHeadersTimeoutMs).toBe(400_000);
  });

  // 【補足】本文が ReadableStream（一度読むと消費されて再利用できない）の場合は再送できないので、
  // 宣言が 5 回でも試行 1 回に下げる。以下 3 つは本文の再送可否（bodyReplayable）と試行回数の関係を確認する。
  it('downgrades an unreplayable body to a single attempt', async () => {
    const request = declaration({
      method: 'POST',
      maxAttempts: 5,
      body: new ReadableStream<Uint8Array>(),
    });

    await run(request);

    expect(request.bodyReplayable).toBe(false);
    expect(request.maxAttempts).toBe(1);
  });

  // 【補足】本文が文字列で再送可能でも、ストリーミング応答なら試行 1 回に制限する（途中まで出力した後の再送は重複になるため）。
  it('caps a stream to a single attempt even when more are declared', async () => {
    const request = declaration({
      method: 'POST',
      streamResponse: true,
      maxAttempts: 5,
      body: JSON.stringify({ prompt: 'hi' }),
    });

    await run(request);

    expect(request.bodyReplayable).toBe(true);
    expect(request.maxAttempts).toBe(1);
  });

  it('keeps the declared budget when the body can be replayed', async () => {
    const request = declaration({
      method: 'POST',
      maxAttempts: 5,
      body: JSON.stringify({ prompt: 'hi' }),
    });

    await run(request);

    expect(request.bodyReplayable).toBe(true);
    expect(request.maxAttempts).toBe(5);
  });

  // 【補足】応答本文を読む側（CustomResponse）もタイムアウトやサイズ上限を必要とするので、確定値が応答にも写される。
  it('mirrors the settled streaming budgets onto the response', async () => {
    const request = declaration({
      streamResponse: true,
      maxResponseBytes: 1_024,
      firstPayloadTimeoutMs: 2_000,
      bodyIdleTimeoutMs: 3_000,
      resetTimeoutOnStreamActivity: true,
    });

    const { response } = await run(request);

    expect(response.streamResponse).toBe(true);
    expect(response.maxBytes).toBe(1_024);
    expect(response.firstPayloadTimeoutMs).toBe(2_000);
    expect(response.bodyIdleTimeoutMs).toBe(3_000);
    expect(response.resetTimeoutOnStreamActivity).toBe(true);
  });

  it('keeps the default byte limit when none is declared', async () => {
    const { response } = await run(declaration());

    expect(response.maxBytes).toBe(DEFAULT_MAX_RESPONSE_BYTES);
  });

  // 【補足】以下 3 つは入力検証。試行回数・各タイムアウトは正の整数でなければならず、0・負数・小数は
  // ClientError として拒否する（設定ミスを黙って補正せず早期に知らせるため）。
  it('rejects a non-positive-integer attempt budget', async () => {
    await expect(run(declaration({ maxAttempts: 0 }))).rejects.toThrow(
      'maxAttempts must be a positive integer',
    );
    await expect(run(declaration({ maxAttempts: 1.5 }))).rejects.toThrow(
      'maxAttempts must be a positive integer',
    );
  });

  it('rejects a missing or non-positive connect budget', async () => {
    const zero = run(declaration({ connectTimeoutMs: 0 }));

    await expect(zero).rejects.toBeInstanceOf(ClientError);
    await expect(zero).rejects.toThrow(
      'connectTimeoutMs must be a positive integer',
    );
    await expect(run(declaration({ connectTimeoutMs: 1.5 }))).rejects.toThrow(
      'connectTimeoutMs must be a positive integer',
    );
  });

  it('rejects a non-positive or fractional optional budget', async () => {
    await expect(run(declaration({ firstPayloadTimeoutMs: 0 }))).rejects.toThrow(
      'firstPayloadTimeoutMs must be a positive integer',
    );
    await expect(run(declaration({ bodyIdleTimeoutMs: -1 }))).rejects.toThrow(
      'bodyIdleTimeoutMs must be a positive integer',
    );
    await expect(run(declaration({ bodyIdleTimeoutMs: 1_500.5 }))).rejects.toThrow(
      'bodyIdleTimeoutMs must be a positive integer',
    );
  });

  // 【補足】このバルブ自身は再試行しない（再試行は後続の RetryValve の責務）。後続を 1 回だけ呼ぶことを確認する。
  it('settles once and passes control to the next valve once', async () => {
    const request = declaration({ maxAttempts: 3 });

    const { terminal } = await run(request);

    expect(terminal.calls).toBe(1);
    // 结算发生在上游，尝试预算不会再被本阀改写。
    // 確定は上流（本バルブの処理時）で済んでおり、試行回数の予算がこのバルブによって再度書き換えられることはない。
    expect(request.maxAttempts).toBe(3);
  });
});
