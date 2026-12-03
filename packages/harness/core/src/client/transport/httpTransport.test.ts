/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CustomRequest } from '../request/customRequest.js';
import { CustomResponse } from '../response/customResponse.js';
import { HttpTransport } from './httpTransport.js';
import {
  bindModelRequestPhysicalObservation,
  registerModelRequestPhysicalObservation,
} from './modelRequestPhysicalObservation.js';
import { onModelRequestObservation } from '../../model-request/request-scope.js';
import type { ModelRequestObserver } from '../../model-request/types.js';

// 【補足】このファイルの役割: httpTransport.ts の HttpTransport（CustomRequest を fetch の引数に変換して実際に送信する、
// パイプライン終端の HTTP 実装）の単体テスト。検証観点は 3 つ:
// 1. 呼び出し側の中断: 中断理由をそのまま伝え、余計なタイマーを作らない
// 2. ストリーミング時の期限: 応答ヘッダー期限は fetch に渡し、本文のアイドル監視は読み取り側に任せる（fetch には 0）
// 3. 物理送信の観測（modelRequestPhysicalObservation.ts）: 送信ごとのイベント発行・所要時間計測・機微情報を含めないこと・
//    観測側が失敗しても本来の送信結果を壊さないこと
//
// 【補足】utils/fetch.ts をモックし、実際のネットワーク送信を fetches.send（vi.fn()）に置き換える。
// プロキシ経由（proxiedFetch）と IP 直結（fetchWithResolvedIp）のどちらも同じモックにして、送信回数と引数を検証できるようにする。
// withFetchTimeouts は受け取ったタイムアウト設定を init にそのまま載せるだけにし、渡された値を検査できるようにしている。
// vi.hoisted() は、巻き上げられた vi.mock() のファクトリからも参照できるようにモックの実体を先に作るため。
const fetches = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock('../../utils/fetch.js', () => ({
  proxiedFetch: fetches.send,
  fetchWithResolvedIp: fetches.send,
  withFetchTimeouts: (init: RequestInit, timeouts: object) => ({
    ...init,
    timeouts,
  }),
}));

function request(
  options: Partial<ConstructorParameters<typeof CustomRequest>[0]> = {},
) {
  return new CustomRequest({
    url: 'https://example.test/resource',
    method: 'GET',
    headers: {},
    streamResponse: false,
    connectTimeoutMs: 3_000,
    responseHeadersTimeoutMs: 30_000,
    ...options,
  });
}

// 【補足】偽タイマー（fake timers）を使うのは、vi.getTimerCount() で「transport がタイマーを作っていないか」を数えるためと、
// 観測テストで所要時間を決定的（15ms ちょうど等）にするため。
beforeEach(() => {
  vi.useFakeTimers();
  fetches.send.mockReset();
});
afterEach(() => vi.useRealTimers());

describe('HttpTransport caller cancellation', () => {
  // 【補足】テスト名の意味:「呼び出し側の中断理由をそのまま保持する」。
  // fetch のモックは signal の abort イベントで signal.reason を reject する（本物の fetch と同じ振る舞い）。
  // 呼び出し側が abort(reason) したら、transport が独自のエラーに包み替えず reason そのものが投げられることを確認する。
  // 上位はこの reason を見て「ユーザー中断」か「タイムアウト」かを区別するため、包み替えると判定が壊れる。
  it('调用方取消原因原样保留', async () => {
    const caller = new AbortController();
    fetches.send.mockImplementation(
      async (_url: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal!.addEventListener(
            'abort',
            () => reject(init.signal!.reason),
            { once: true },
          );
        }),
    );
    const pending = new HttpTransport()
      .invoke(request({ signal: caller.signal }), CustomResponse.initial())
      .catch((error: unknown) => error);
    const reason = new Error('caller cancelled');
    caller.abort(reason);
    expect(await pending).toBe(reason);
    expect(vi.getTimerCount()).toBe(0);
  });

  // 【補足】テスト名の意味:「呼び出し側の signal をそのまま fetch に渡し、新しいタイマーを作らない」。
  // タイムアウトは withFetchTimeouts（fetch 側の仕組み）に任せるので、transport 内で setTimeout を使う必要はない。
  it('直接传递调用方信号，不新建定时器', async () => {
    fetches.send.mockResolvedValue(new Response('ok'));
    const caller = new AbortController();
    await new HttpTransport().invoke(
      request({ signal: caller.signal }),
      CustomResponse.initial(),
    );
    expect(fetches.send.mock.calls[0][1].signal).toBe(caller.signal);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('HttpTransport stream deadlines', () => {
  // 【補足】テスト名の意味:「ストリーミング要求には確定済みの応答ヘッダー期限を付け、本文のアイドル監視はストリーム読み取り層に任せる」。
  // fetch に渡るのは接続期限・リクエスト期限（＝応答ヘッダー期限）で、bodyIdleTimeoutMs は 0（fetch 側では監視しない）になる。
  // ストリーミングの本文アイドル判定は「最初のデータ前は数えない」等の特別扱いが必要なため、CustomResponse 側で行う【推測】。
  it('流式请求带上已结算的响应头期限，正文空闲交给读流层', async () => {
    fetches.send.mockResolvedValue(new Response('ok'));
    await new HttpTransport().invoke(
      request({
        method: 'POST',
        streamResponse: true,
        responseHeadersTimeoutMs: 3_600_000,
        bodyIdleTimeoutMs: 900_000,
      }),
      CustomResponse.initial(),
    );
    expect(fetches.send.mock.calls[0][1].timeouts).toEqual({
      connectTimeoutMs: 3_000,
      requestTimeoutMs: 3_600_000,
      bodyIdleTimeoutMs: 0,
    });
  });
});

// 【補足】「物理送信の観測」: 1 つの論理リクエスト（Provider 側の再試行を含む）が、実際にネットワークへ何回送られ、
// 応答ヘッダーまで何 ms かかったかを、model-request/request-scope.ts の購読者（onModelRequestObservation）へ通知する仕組み。
// identity は最初の論理リクエストの識別子、actualIdentity は再試行で requestId が変わった実際のリクエストの識別子。
// register → bind でリクエストオブジェクトと観測スコープを結び付けてから送信する。
// 偽タイマーは setTimeout / clearTimeout / performance（所要時間の計測に使う時計）だけを偽装する。
describe('HttpTransport passive physical observations', () => {
  const identity = {
    sessionId: 'physical-session',
    requestSetId: 'physical-task',
    requestId: 'initial-request',
  };
  const actualIdentity = { ...identity, requestId: 'retry-request' };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  });
  afterEach(() => vi.restoreAllMocks());

  // 【補足】同じリクエストオブジェクトを 2 回送信（Client 層の再送を再現）し、次を確認する:
  // 1. 送信ごとに physical_send → physical_response_headers の 2 イベントが出て、attempt_index が 1, 1, 2, 2 と増える
  // 2. 各イベントは実際の request_id と最初の initial_request_id の両方を持つ（再試行後も元の論理リクエストに紐付く）
  // 3. 所要時間 duration_ms は偽タイマーで進めた 15ms と一致する
  // 4. 観測データに Authorization ヘッダーやプロンプト本文が含まれない（機微情報の漏洩防止）。一方で fetch には正しく渡っている
  // register の解除後も、bind 済みのリクエストは固定されたスコープで観測され続けることも確認する。
  it('keeps the initial scope and records every same-ID Client replay with actual duration', async () => {
    const observe = vi.fn<ModelRequestObserver>();
    const stop = onModelRequestObservation(identity, observe);
    const unregister = registerModelRequestPhysicalObservation(actualIdentity, {
      identity,
      model: 'test-model',
      attempt: 2,
    });
    const input = request({
      requestId: actualIdentity.requestId,
      headers: { Authorization: 'private-token' },
      body: 'private prompt body',
    });
    bindModelRequestPhysicalObservation(input, actualIdentity);
    // A bound send retains its fixed scope after Provider registration ends.
    // 結び付け（bind）済みの送信は、Provider 側の登録が終了した後も固定されたスコープを保持する。
    unregister();
    fetches.send.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 15));
      return new Response('ok', { status: 200 });
    });
    try {
      const transport = new HttpTransport();
      for (let attempt = 1; attempt <= 2; attempt++) {
        const output = CustomResponse.initial();
        const pending = transport.invoke(input, output);
        await vi.advanceTimersByTimeAsync(15);
        await pending;
        expect(output.status).toBe(200);
      }
      expect(fetches.send).toHaveBeenCalledTimes(2);
      expect(observe.mock.calls.map(([record]) => record.data['stage'])).toEqual([
        'physical_send',
        'physical_response_headers',
        'physical_send',
        'physical_response_headers',
      ]);
      expect(
        observe.mock.calls.map(([record]) => record.data['attempt_index']),
      ).toEqual([1, 1, 2, 2]);
      for (const [record] of observe.mock.calls) {
        expect(record).toMatchObject({
          kind: 'physical',
          request_id: 'retry-request',
          initial_request_id: 'initial-request',
          model: 'test-model',
          attempt: 2,
        });
        if (record.data['stage'] === 'physical_response_headers') {
          expect(record.data).toMatchObject({
            duration_ms: 15,
            status_code: 200,
          });
        }
      }
      expect(JSON.stringify(observe.mock.calls)).not.toContain('private-token');
      expect(JSON.stringify(observe.mock.calls)).not.toContain(
        'private prompt',
      );
      expect(fetches.send.mock.calls[0][1]).toMatchObject({
        headers: { Authorization: 'private-token' },
        body: 'private prompt body',
      });
    } finally {
      stop();
      unregister();
    }
  });

  // 【補足】送信が失敗した場合は physical_send_error イベントに所要時間とエラーコード（ECONNRESET）を記録しつつ、
  // 呼び出し側には fetch が投げた元のエラーをそのまま（同一参照で）伝える。観測のためにエラーを加工しないことの確認。
  it('records send-error duration while preserving the original fetch rejection', async () => {
    const observe = vi.fn<ModelRequestObserver>();
    const stop = onModelRequestObservation(identity, observe);
    const unregister = registerModelRequestPhysicalObservation(actualIdentity, {
      identity,
      model: 'test-model',
    });
    const input = request();
    bindModelRequestPhysicalObservation(input, actualIdentity);
    const original = Object.assign(new Error('socket failed'), {
      code: 'ECONNRESET',
    });
    fetches.send.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 12));
      throw original;
    });
    try {
      const pending = new HttpTransport().invoke(
        input,
        CustomResponse.initial(),
      );
      const rejected = pending.catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(12);
      expect(await rejected).toBe(original);
      expect(observe).toHaveBeenLastCalledWith(
        expect.objectContaining({
          request_id: 'retry-request',
          initial_request_id: 'initial-request',
          data: expect.objectContaining({
            stage: 'physical_send_error',
            duration_ms: 12,
            error_code: 'ECONNRESET',
          }),
        }),
      );
    } finally {
      stop();
      unregister();
    }
  });

  // 【補足】観測側の失敗（購読者が同期的に例外 / 非同期に reject / 時計 performance.now() が例外）が起きても、
  // 本来の応答はそのまま返り、送信は 1 回だけで、タイマーも残らないこと。観測はあくまで診断用で、送信を妨げてはならない。
  it.each(['sync-observer', 'async-observer', 'clock'] as const)(
    'preserves the response when the %s fails',
    async (failure) => {
      const observe: ModelRequestObserver =
        failure === 'async-observer'
          ? async () => {
              throw new Error('async observer failed');
            }
          : () => {
              if (failure === 'sync-observer')
                throw new Error('observer failed');
            };
      const stop = onModelRequestObservation(identity, observe);
      const unregister = registerModelRequestPhysicalObservation(
        actualIdentity,
        {
          identity,
          model: 'test-model',
        },
      );
      const input = request();
      bindModelRequestPhysicalObservation(input, actualIdentity);
      if (failure === 'clock') {
        vi.spyOn(performance, 'now').mockImplementation(() => {
          throw new Error('clock failed');
        });
      }
      const response = new Response('original response');
      fetches.send.mockResolvedValue(response);
      try {
        const output = CustomResponse.initial();
        await new HttpTransport().invoke(input, output);
        expect(output.raw).toBe(response);
        expect(fetches.send).toHaveBeenCalledOnce();
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        stop();
        unregister();
      }
    },
  );

  // 【補足】購読者が 1 人もいなければ時計（performance.now()）を読まない。観測しない通常時に余計な処理をしないための最適化の確認。
  it('does not read a diagnostic clock without a listener', async () => {
    const clock = vi.spyOn(performance, 'now');
    const response = new Response('ok');
    fetches.send.mockResolvedValue(response);
    const input = request();
    const unregister = registerModelRequestPhysicalObservation(actualIdentity, {
      identity,
      model: 'test-model',
    });
    bindModelRequestPhysicalObservation(input, actualIdentity);
    await new HttpTransport().invoke(input, CustomResponse.initial());
    unregister();
    expect(clock).not.toHaveBeenCalled();
  });
});
