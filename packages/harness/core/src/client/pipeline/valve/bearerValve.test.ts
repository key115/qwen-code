/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';

import type { BearerResolver } from '../../../auth/bearerResolver.js';
import { CustomRequest } from '../../request/customRequest.js';
import { CustomResponse } from '../../response/customResponse.js';
import { BearerValve } from './bearerValve.js';
import { BaseValve } from './valve.js';

// 【補足】このファイルの役割: bearerValve.ts の BearerValve（Authorization: Bearer ヘッダーを付ける認証バルブ）の単体テスト。
// トークン取得の優先順位（非同期 > 同期）と、HTTP 401 時に refreshBearer() で 1 回だけトークンを更新して
// 再送する挙動を検証する。本番では outboundPipelineFactory.ts で endpoint バルブの直後に組み込まれる。
//
// 【補足】RespondingValve は BearerValve の後ろにつなぐ「サーバー役」のテスト用バルブ。
// 受け取った Authorization ヘッダーを seen に記録し、statuses の順にステータスコードを返す
// （呼ばれた回数が配列長を超えたら最後の値を返し続ける）。
class RespondingValve extends BaseValve {
  readonly seen: Array<string | null> = [];

  constructor(private readonly statuses: readonly number[]) {
    super();
  }

  async invoke(
    input: CustomRequest,
    output: CustomResponse,
  ): Promise<void> {
    this.seen.push(input.headers['Authorization'] ?? null);
    const status = this.statuses[Math.min(this.seen.length - 1, this.statuses.length - 1)];
    output.raw = new Response(null, { status });
  }
}

function request(): CustomRequest {
  return new CustomRequest({
    url: 'https://example.test/chat/completions',
    method: 'POST',
    headers: {},
    streamResponse: false,
  });
}

function chain(resolver: BearerResolver, statuses: readonly number[]) {
  const responder = new RespondingValve(statuses);
  const valve = new BearerValve(resolver);
  valve.setNext(responder);
  return { valve, responder };
}

describe('BearerValve', () => {
  // 【補足】getBearerAsync があればそちらを優先する。OAuth のように期限切れ前に自動更新（rotating）される
  // トークンは非同期でしか最新値を得られないため。
  it('prefers the asynchronous bearer read', async () => {
    const resolver: BearerResolver = {
      getBearer: () => 'sync-token',
      getBearerAsync: async () => 'rotating-token',
    };
    const { valve, responder } = chain(resolver, [200]);

    await valve.invoke(request(), CustomResponse.initial());

    expect(responder.seen).toEqual(['Bearer rotating-token']);
  });

  // 【補足】getBearerAsync が無い（固定 API キーなど）なら同期の getBearer を使う。
  it('falls back to the synchronous bearer read', async () => {
    const { valve, responder } = chain({ getBearer: () => 'sync-token' }, [200]);

    await valve.invoke(request(), CustomResponse.initial());

    expect(responder.seen).toEqual(['Bearer sync-token']);
  });

  // 【補足】401（認証失敗）が返ったら、失効したトークンを引数に refreshBearer() を呼んで新トークンを得て、
  // 後続のバルブを 1 回だけ再実行する。最終的な出力は再送後の 200 になる。
  it('renews the credential once after HTTP 401', async () => {
    const refreshBearer = vi.fn(async () => 'fresh-token');
    const resolver: BearerResolver = {
      getBearer: () => undefined,
      getBearerAsync: async () => 'stale-token',
      refreshBearer,
    };
    const { valve, responder } = chain(resolver, [401, 200]);

    const output = CustomResponse.initial();
    await valve.invoke(request(), output);

    expect(refreshBearer).toHaveBeenCalledWith('stale-token');
    expect(responder.seen).toEqual(['Bearer stale-token', 'Bearer fresh-token']);
    expect(output.raw?.status).toBe(200);
  });

  // 【補足】更新後も 401 なら、それ以上は再試行しない（無限ループ防止）。401 の応答をそのまま上位へ返す。
  it('does not retry a second 401', async () => {
    const refreshBearer = vi.fn(async () => 'fresh-token');
    const { valve, responder } = chain(
      {
        getBearer: () => undefined,
        getBearerAsync: async () => 'stale-token',
        refreshBearer,
      },
      [401, 401],
    );

    const output = CustomResponse.initial();
    await valve.invoke(request(), output);

    expect(refreshBearer).toHaveBeenCalledTimes(1);
    expect(responder.seen).toHaveLength(2);
    expect(output.raw?.status).toBe(401);
  });

  // 【補足】refreshBearer を持たない resolver（更新手段が無い）では、401 を受けても再送しない。
  it('leaves 401 untouched without a refresh hook', async () => {
    const { valve, responder } = chain(
      { getBearer: () => undefined, getBearerAsync: async () => 'stale-token' },
      [401],
    );

    const output = CustomResponse.initial();
    await valve.invoke(request(), output);

    expect(responder.seen).toHaveLength(1);
    expect(output.raw?.status).toBe(401);
  });
});
