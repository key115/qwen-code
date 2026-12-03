/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { CustomRequest } from '../../request/customRequest.js';
import { CustomResponse } from '../../response/customResponse.js';
import { RetryValve } from './retryValve.js';
import { BaseValve } from './valve.js';

// 【補足】このファイルの役割: retryValve.ts の RetryValve（送信失敗時に、再送しても安全かを判定して後続を再実行するバルブ）の
// 単体テスト。判定規則を失敗の種類ごとに検証する:
// - 429 / 503（サーバーが要求を実行していないことが明らか）→ 冪等性に関係なく再送
// - 500 等（実行されたか不明）→ 冪等な要求だけ再送 / 400 等のクライアントエラー → 再送しない
// - 接続前の失敗（ECONNREFUSED: 相手に届いていない）→ 再送 / 通信途中の切断（ECONNRESET）→ 冪等な要求だけ再送
// - 証明書エラー → 再送しても直らないので再送しない
// - 本文が再送不可・試行回数 1・呼び出し側の中断・試行回数未確定 → 再送しない
// 待ち時間（バックオフ）なしで即座に再送する実装なので、タイマー制御は不要。
//
// 【補足】Outcome は 1 回の送信結果の台本（ステータスを返す or 例外を投げる）。
// TypeScript のユニオン型で、`'throws' in outcome` によってどちらの形かを判別している。
/** One scripted transport outcome per send. （送信 1 回ごとの、台本どおりの transport の結果。） */
type Outcome = { status: number } | { throws: unknown };

// 【補足】台本（outcomes）どおりに結果を返す transport 役のバルブ。送信回数（sendCount）と送信先 URL を記録する。
// 台本の長さを超えて呼ばれたら最後の結果を繰り返す（「毎回 429」などを 1 要素で表せる）。
class ScriptedTransport extends BaseValve {
  readonly seenUrls: string[] = [];
  private index = 0;

  constructor(private readonly outcomes: readonly Outcome[]) {
    super();
  }

  get sendCount(): number {
    return this.index;
  }

  invoke(request: CustomRequest, response: CustomResponse): Promise<void> {
    const outcome =
      this.outcomes[Math.min(this.index, this.outcomes.length - 1)];
    this.index++;
    this.seenUrls.push(request.url);
    if ('throws' in outcome) return Promise.reject(outcome.throws);
    // `status` is derived from `raw`, so the raw response is the only writable
    // surface a transport has.
    // `status` は `raw` から導出されるので、transport が書き込める面は raw 応答だけである。
    response.raw = new Response(null, { status: outcome.status });
    return Promise.resolve();
  }
}

// 【補足】ResilienceValve による確定済みのリクエストを模して作るヘルパー（既定: 冪等でない POST・試行 3 回・本文再送可）。
function settled(
  overrides: Partial<{
    idempotent: boolean;
    maxAttempts: number;
    bodyReplayable: boolean;
    method: string;
    signal: AbortSignal;
  }> = {},
): CustomRequest {
  const request = new CustomRequest({
    url: 'https://api.example.test/v1/chat',
    method: overrides.method ?? 'POST',
    headers: {},
    streamResponse: false,
    body: '{}',
    signal: overrides.signal,
  });
  // Mirrors what ResilienceValve writes back before the retry stage runs.
  // リトライ段階が動く前に ResilienceValve が書き戻す内容を再現する。
  request.idempotent = overrides.idempotent ?? false;
  request.maxAttempts = overrides.maxAttempts ?? 3;
  request.bodyReplayable = overrides.bodyReplayable ?? true;
  return request;
}

// 【補足】Node.js のネットワークエラー（code プロパティに ECONNREFUSED 等を持つ）を模したエラーを作る。
function netError(code: string): Error {
  return Object.assign(new Error(code), { code });
}

// 【補足】HTTP エラーは応答として返るのではなく、statusCode 付きの例外に「畳み込まれて（folded）」投げられることがある。
// テスト名の "folded 429" はこの形を指す。
/** What an error gate below throws when a send returns non-2xx. （下流のエラー判定が、2xx 以外の応答のときに投げるエラー。） */
function statusError(statusCode: number): Error {
  return Object.assign(new Error(`op failed: HTTP ${statusCode}`), {
    statusCode,
  });
}

async function run(
  request: CustomRequest,
  transport: ScriptedTransport,
): Promise<CustomResponse> {
  const valve = new RetryValve();
  valve.setNext(transport);
  const response = CustomResponse.initial();
  await valve.invoke(request, response);
  return response;
}

describe('RetryValve', () => {
  // 【補足】証明書の拒否（期限切れなど）は何度送っても同じ結果になるので再送しない。code の有無どちらでも判定できること。
  it.each([undefined, 'CERT_HAS_EXPIRED'])(
    'does not replay a certificate rejection (code=%s)',
    async (code) => {
      const error = Object.assign(new Error('certificate has expired'), { code });
      const transport = new ScriptedTransport([{ throws: error }]);
      await expect(run(settled(), transport)).rejects.toBe(error);
      expect(transport.sendCount).toBe(1);
    },
  );

  // 【補足】例外に畳み込まれた 429（レート制限）は再送し、2 回目の成功応答を返す。
  it('re-issues a folded 429 and returns the recovered response', async () => {
    const transport = new ScriptedTransport([
      { throws: statusError(429) },
      { status: 200 },
    ]);
    const response = await run(settled(), transport);
    expect(transport.sendCount).toBe(2);
    expect(response.status).toBe(200);
  });

  // 【補足】再送のたびに URL が変わらない（接続先の切り替えはこのバルブの責務ではない）ことを確認する。
  it('keeps every re-issue on the same URL', async () => {
    const transport = new ScriptedTransport([
      { throws: statusError(429) },
      { throws: statusError(429) },
      { status: 200 },
    ]);
    await run(settled(), transport);
    expect(new Set(transport.seenUrls).size).toBe(1);
    expect(transport.seenUrls).toHaveLength(3);
  });

  // 【補足】失敗が続いても maxAttempts（初回を含む試行回数）で止め、最後の失敗をそのまま投げる。
  it('stops at maxAttempts and surfaces the last failure', async () => {
    const error = statusError(429);
    const transport = new ScriptedTransport([{ throws: error }]);
    await expect(run(settled({ maxAttempts: 3 }), transport)).rejects.toBe(
      error,
    );
    expect(transport.sendCount).toBe(3);
  });

  // 【補足】503 も「未実行」が明らかなので、冪等でない要求でも再送する。
  it('re-issues a status an error gate folded into a thrown error', async () => {
    const transport = new ScriptedTransport([
      { throws: statusError(503) },
      { status: 200 },
    ]);
    const response = await run(settled({ idempotent: false }), transport);
    expect(transport.sendCount).toBe(2);
    expect(response.status).toBe(200);
  });

  // 【補足】400（リクエスト内容の誤り）は再送しても直らないので、そのまま投げる。
  it('surfaces a thrown 400 without re-issuing', async () => {
    const error = statusError(400);
    const transport = new ScriptedTransport([{ throws: error }]);
    await expect(run(settled(), transport)).rejects.toBe(error);
    expect(transport.sendCount).toBe(1);
  });

  // 【補足】500 はサーバー側で処理が実行されたか分からない。冪等でない要求（POST）を再送すると二重実行の恐れがあるので再送しない。
  it('withholds an undecided 500 from a non-idempotent request', async () => {
    const error = statusError(500);
    const transport = new ScriptedTransport([{ throws: error }]);
    await expect(run(settled({ idempotent: false }), transport)).rejects.toBe(
      error,
    );
    expect(transport.sendCount).toBe(1);
  });

  // 【補足】冪等な要求（GET）なら二重実行しても害がないので、500 でも再送する。
  it('re-issues an undecided 500 for an idempotent request', async () => {
    const transport = new ScriptedTransport([
      { throws: statusError(500) },
      { status: 200 },
    ]);
    const response = await run(
      settled({ idempotent: true, method: 'GET' }),
      transport,
    );
    expect(transport.sendCount).toBe(2);
    expect(response.status).toBe(200);
  });

  // 【補足】接続拒否（ECONNREFUSED）は相手に要求が届いていないことが確実なので、冪等でなくても再送する。
  it('re-issues a connect failure that never reached the peer', async () => {
    const transport = new ScriptedTransport([
      { throws: netError('ECONNREFUSED') },
      { status: 200 },
    ]);
    const response = await run(settled({ idempotent: false }), transport);
    expect(transport.sendCount).toBe(2);
    expect(response.status).toBe(200);
  });

  // 【補足】通信途中の切断（ECONNRESET）は要求が届いた可能性があるため、冪等でない要求は再送しない。
  it('surfaces a mid-flight reset for a non-idempotent request', async () => {
    const error = netError('ECONNRESET');
    const transport = new ScriptedTransport([{ throws: error }]);
    await expect(run(settled({ idempotent: false }), transport)).rejects.toBe(
      error,
    );
    expect(transport.sendCount).toBe(1);
  });

  // 【補足】同じ途中切断でも、冪等な要求なら再送する。
  it('re-issues a mid-flight reset for an idempotent request', async () => {
    const transport = new ScriptedTransport([
      { throws: netError('ECONNRESET') },
      { status: 200 },
    ]);
    const response = await run(
      settled({ idempotent: true, method: 'GET' }),
      transport,
    );
    expect(transport.sendCount).toBe(2);
    expect(response.status).toBe(200);
  });

  // 【補足】本文が再送不可（ストリーム本文など）なら、再送してよい失敗（429）でも再送できない。
  it('refuses to re-issue when the body cannot be replayed', async () => {
    const error = statusError(429);
    const transport = new ScriptedTransport([{ throws: error }]);
    await expect(
      run(settled({ bodyReplayable: false }), transport),
    ).rejects.toBe(error);
    expect(transport.sendCount).toBe(1);
  });

  // 【補足】maxAttempts: 1（ストリーミング要求など）なら 1 回だけ送る。
  it('honours a single attempt', async () => {
    const error = statusError(429);
    const transport = new ScriptedTransport([{ throws: error }]);
    await expect(run(settled({ maxAttempts: 1 }), transport)).rejects.toBe(
      error,
    );
    expect(transport.sendCount).toBe(1);
  });

  it('counts pre-request failures against maxAttempts', async () => {
    // Connect failures never reach the peer, but each one is still a send, so
    // the loop stops at the declared count instead of retrying forever.
    // 接続失敗は相手に届いていないが、それでも 1 回の送信には違いないので、無限に再試行せず宣言された回数で止まる。
    const transport = new ScriptedTransport([
      { throws: netError('ECONNREFUSED') },
    ]);
    await expect(run(settled({ maxAttempts: 3 }), transport)).rejects.toThrow(
      'ECONNREFUSED',
    );
    expect(transport.sendCount).toBe(3);
  });

  // 【補足】呼び出し側が中断したら、再送可能な失敗（ECONNREFUSED）でも再送しない。
  // 無名クラスのバルブを挟み、1 回目の送信直前に abort() してから transport に渡すことで「送信中に中断された」状況を作る。
  it('stops immediately once the caller aborts', async () => {
    const controller = new AbortController();
    const request = settled({ signal: controller.signal });
    const transport = new ScriptedTransport([
      { throws: netError('ECONNREFUSED') },
    ]);
    const valve = new RetryValve();
    valve.setNext(
      new (class extends BaseValve {
        invoke(input: CustomRequest, output: CustomResponse): Promise<void> {
          controller.abort();
          return transport.invoke(input, output);
        }
      })(),
    );
    await expect(
      valve.invoke(request, CustomResponse.initial()),
    ).rejects.toThrow();
    expect(transport.sendCount).toBe(1);
  });

  // 【補足】ResilienceValve を通らず maxAttempts が未確定のリクエストは、安全側に倒して 1 回だけ送る。
  it('sends once without replay when maxAttempts was never settled', async () => {
    const request = new CustomRequest({
      url: 'https://api.example.test/v1/chat',
      method: 'POST',
      headers: {},
      streamResponse: false,
      body: '{}',
    });
    const error = statusError(429);
    const transport = new ScriptedTransport([
      { throws: error },
      { status: 200 },
    ]);
    await expect(run(request, transport)).rejects.toBe(error);
    expect(transport.sendCount).toBe(1);
  });
});
