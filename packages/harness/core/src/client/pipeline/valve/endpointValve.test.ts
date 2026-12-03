/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';

import { ClientError, NETWORK_FAILURE_CODE } from '../../clientError.js';
import type {
  EndpointResolver,
  ResolvedEndpoint,
} from '../../endpoint/endpointResolver.js';
import {
  INFERENCE,
  PUBLIC,
  type EndpointSource,
} from '../../endpoint/endpoint.js';
import { CustomRequest } from '../../request/customRequest.js';
import type { IpSource, ResolvedIp } from '../../ip/ipResolver.js';
import { CustomResponse } from '../../response/customResponse.js';
import { EndpointValve } from './endpointValve.js';
import { IpValveError } from './ipValve.js';
import { BaseValve } from './valve.js';
import { ValveError } from './valveError.js';

// 【補足】このファイルの役割: endpointValve.ts の EndpointValve（送信先エンドポイントを解決してリクエストの origin に設定し、
// 送信結果を EndpointResolver へ success / failure として報告するバルブ）の単体テスト。
// 報告はエンドポイント選択（どの接続先が健全か）に使われるため、「接続先のせいで失敗した」場合だけ failure とし、
// 相手が HTTP ステータスを返した・ユーザーが中断した・IP 側の問題と判明している場合は success とする。
// その分類が正しいかを、後続バルブにさまざまな例外を投げさせて検証する。
//
// 【補足】ヘルパーの役割:
// - endpoint(): 解決結果（ResolvedEndpoint）のダミー。report は vi.fn() で、報告内容を検証できる
// - resolverOf(): 決まった解決結果を返す EndpointResolver のモック
// - request(): origin（接続先）未指定の相対パスのリクエスト。origin を渡すと「固定（pinned）」になる
// - chain(): EndpointValve の後ろに、任意の処理 run を行う NextValve をつなぐ

/** Terminal valve standing in for the rest of the chain. （連鎖の残り部分の代役を務める終端バルブ。） */
class NextValve extends BaseValve {
  constructor(
    private readonly run: (output: CustomResponse) => Promise<void> | void,
  ) {
    super();
  }

  async invoke(_input: CustomRequest, output: CustomResponse): Promise<void> {
    await this.run(output);
  }
}

function endpoint(
  report: (options: { outcome: 'success' | 'failure' }) => void = vi.fn(),
): ResolvedEndpoint {
  return {
    origin: 'https://elected.test',
    type: INFERENCE,
    scope: PUBLIC,
    source: 'elected' as EndpointSource,
    report,
  };
}

function resolverOf(resolved: ResolvedEndpoint | undefined) {
  const resolve = vi.fn(async () => resolved);
  const resolver: EndpointResolver = { resolve };
  return { resolver, resolve };
}

function request(
  options: { origin?: string; signal?: AbortSignal } = {},
): CustomRequest {
  return new CustomRequest({
    path: '/chat/completions',
    method: 'POST',
    headers: {},
    streamResponse: false,
    origin: options.origin,
    signal: options.signal,
  });
}

function chain(
  resolver: EndpointResolver,
  run: (output: CustomResponse) => Promise<void> | void,
): EndpointValve {
  const valve = new EndpointValve(resolver);
  valve.setNext(new NextValve(run));
  return valve;
}

describe('EndpointValve', () => {
  // 【補足】origin 無しのリクエストは resolve() で接続先を得て、後続バルブの実行中だけ origin に設定する。
  // 正常終了したら success を報告し、終了後は origin を元（undefined）に戻す。
  it('resolves a request without an origin and reports success', async () => {
    const report = vi.fn();
    const { resolver, resolve } = resolverOf(endpoint(report));
    const input = request();
    let seenOrigin: string | undefined;
    const valve = chain(resolver, (output) => {
      seenOrigin = input.origin;
      output.raw = new Response(null, { status: 200 });
    });

    await valve.invoke(input, CustomResponse.initial());

    expect(resolve).toHaveBeenCalledTimes(1);
    expect(seenOrigin).toBe('https://elected.test');
    expect(input.origin).toBeUndefined();
    expect(report).toHaveBeenCalledWith({ outcome: 'success' });
  });

  // 【補足】origin を戻しておくのは、外側のリトライで同じリクエストオブジェクトを再送したときに改めて resolve() し、
  // 別の接続先（ここでは 2 回目に next.test）を選び直せるようにするため。resolve が 2 回呼ばれることで確認する。
  it('restores the origin so an outer retry resolves again', async () => {
    const first = endpoint();
    const second: ResolvedEndpoint = {
      ...endpoint(),
      origin: 'https://next.test',
    };
    const resolve = vi
      .fn()
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce(second);
    const valve = chain({ resolve }, (output) => {
      output.raw = new Response(null, { status: 200 });
    });
    const input = request();

    await valve.invoke(input, CustomResponse.initial());
    await valve.invoke(input, CustomResponse.initial());

    expect(resolve).toHaveBeenCalledTimes(2);
    expect(input.origin).toBeUndefined();
  });

  // 【補足】呼び出し側が絶対 URL で origin を固定（pinned）した場合は resolve() せずそのまま使い、
  // 選んでいない接続先について成否を報告（vote）もしない。
  it('keeps a pinned origin and casts no vote', async () => {
    const report = vi.fn();
    const { resolver, resolve } = resolverOf(endpoint(report));
    const valve = chain(resolver, () => {});

    await valve.invoke(
      request({ origin: 'https://pinned.test' }),
      CustomResponse.initial(),
    );

    expect(resolve).not.toHaveBeenCalled();
    expect(report).not.toHaveBeenCalled();
  });

  // 【補足】接続先が解決できない（resolve が undefined）場合は送信のしようがないので、このバルブ自身の失敗として
  // ValveError（step='resolve'）を投げる。
  it('fails hard when the endpoint cannot be resolved', async () => {
    const { resolver } = resolverOf(undefined);
    const valve = chain(resolver, () => {});

    await expect(
      valve.invoke(request(), CustomResponse.initial()),
    ).rejects.toThrow(ValveError);
  });

  // 【補足】接続拒否（ECONNREFUSED）のような「接続先に届かない」失敗は failure として報告し、例外はそのまま伝播する。
  it('reports an unreachable route as failure', async () => {
    const report = vi.fn();
    const valve = chain(resolverOf(endpoint(report)).resolver, () => {
      throw Object.assign(new Error('connect ECONNREFUSED'), {
        code: 'ECONNREFUSED',
      });
    });

    await expect(
      valve.invoke(request(), CustomResponse.initial()),
    ).rejects.toThrow('ECONNREFUSED');
    expect(report).toHaveBeenCalledWith({ outcome: 'failure' });
  });

  // 【補足】503 などの HTTP ステータス付きエラーは「接続先からの応答はあった」ので、接続先自体は健全として success を報告する。
  it('keeps the endpoint when a served status is thrown directly', async () => {
    const report = vi.fn();
    const valve = chain(resolverOf(endpoint(report)).resolver, () => {
      throw new ClientError('unavailable', { statusCode: 503 });
    });

    await expect(
      valve.invoke(request(), CustomResponse.initial()),
    ).rejects.toThrow(ClientError);
    expect(report).toHaveBeenCalledWith({ outcome: 'success' });
  });

  // 【補足】IpValveError（IP バルブが包んだエラー）が解決済み IP（resolvedIp）を持つ場合、失敗は特定 IP の問題で、
  // IP の差し替えで回復できる見込みがある。報告は IP 側（IpValve）が行うので、エンドポイントには success を報告する。
  // また、外へは IpValveError の包みを外した元エラー（wireError）が投げられる（rejects.toBe で同一参照を確認）。
  it('keeps the endpoint while the failure still has an IP to swap', async () => {
    const report = vi.fn();
    const resolvedIp: ResolvedIp = {
      ip: '203.0.113.5',
      source: 'http-dns' as IpSource,
      report: vi.fn(),
    };
    const wireError = Object.assign(new Error('connect ECONNREFUSED'), {
      code: 'ECONNREFUSED',
    });
    const ipError = new IpValveError(wireError, { resolvedIp });
    const valve = chain(resolverOf(endpoint(report)).resolver, () => {
      throw ipError;
    });

    await expect(
      valve.invoke(request(), CustomResponse.initial()),
    ).rejects.toBe(wireError);
    expect(report).toHaveBeenCalledWith({ outcome: 'success' });
  });

  // 【補足】IpValveError でも IP 情報を持たない（IP 解決を使っていない）なら、接続先の失敗として failure を報告する。
  it('reports a failure without IP evidence as failure', async () => {
    const report = vi.fn();
    const wireError = Object.assign(new Error('connect ECONNREFUSED'), {
      code: 'ECONNREFUSED',
    });
    const ipError = new IpValveError(wireError);
    const valve = chain(resolverOf(endpoint(report)).resolver, () => {
      throw ipError;
    });

    await expect(
      valve.invoke(request(), CustomResponse.initial()),
    ).rejects.toBe(wireError);
    expect(report).toHaveBeenCalledWith({ outcome: 'failure' });
  });

  // 【補足】IpValveError に包まれていても、原因連鎖の中に statusCode（ここでは 429）があれば応答はあったので success。
  it('keeps the endpoint when the failure carries a status code', async () => {
    const report = vi.fn();
    const clientError = new ClientError('too many requests', {
      statusCode: 429,
    });
    const ipError = new IpValveError(clientError);
    const valve = chain(resolverOf(endpoint(report)).resolver, () => {
      throw ipError;
    });

    await expect(
      valve.invoke(request(), CustomResponse.initial()),
    ).rejects.toBe(clientError);
    expect(report).toHaveBeenCalledWith({ outcome: 'success' });
  });

  // 【補足】ユーザーによる中断（AbortSignal が aborted）は接続先の責任ではないので success を報告する。
  // これを failure にすると、Esc で止めただけで健全な接続先が不健全扱いされてしまう。
  it('reports a cancelled request as success', async () => {
    const report = vi.fn();
    const controller = new AbortController();
    controller.abort();
    const valve = chain(resolverOf(endpoint(report)).resolver, () => {
      throw new Error('aborted');
    });

    await expect(
      valve.invoke(
        request({ signal: controller.signal }),
        CustomResponse.initial(),
      ),
    ).rejects.toThrow('aborted');
    expect(report).toHaveBeenCalledWith({ outcome: 'success' });
  });

  // 【補足】ただし、最初のデータが時間内に届かない（first payload timeout）ことによる内部の abort は、
  // 理由が NETWORK_FAILURE_CODE の ClientError であり、ネットワーク障害由来なので failure を報告する。
  // 中断の「理由（reason）」で、ユーザー中断とネットワーク起因の中断を区別していることの検証。
  it('reports a first-payload timeout abort as failure', async () => {
    const report = vi.fn();
    const controller = new AbortController();
    const timeout = new ClientError('first payload timeout', {
      code: NETWORK_FAILURE_CODE,
    });
    controller.abort(timeout);
    const valve = chain(resolverOf(endpoint(report)).resolver, () => {
      throw timeout;
    });

    await expect(
      valve.invoke(
        request({ signal: controller.signal }),
        CustomResponse.initial(),
      ),
    ).rejects.toThrow('first payload timeout');
    expect(report).toHaveBeenCalledWith({ outcome: 'failure' });
  });
});
