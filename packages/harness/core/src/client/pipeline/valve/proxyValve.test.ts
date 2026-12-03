/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { ProxyInstance } from '../../proxy/proxyInstance.js';
import { CustomRequest } from '../../request/customRequest.js';
import { CustomResponse } from '../../response/customResponse.js';
import { ProxyValve } from './proxyValve.js';
import { BaseValve } from './valve.js';

// 【補足】このファイルの役割: proxyValve.ts の ProxyValve（リクエストの接続先 origin に応じて HTTP プロキシを選び、
// request.proxy に設定するバルブ）の単体テスト。実際のプロキシ経由接続は transport/httpTransport.ts が request.proxy を見て行う。
// ProxyInstance（プロセス全体のプロキシ設定）は resolve / bypass / set だけを持つダミーオブジェクトで代用し、
// `as unknown as ProxyInstance` で型を合わせている。
//
// 【補足】CapturingValve は何もせず完了するだけの後続バルブ（`void input;` は未使用引数の lint 警告を避ける書き方）。
// routable() は完全 URL（絶対 URL）を持つリクエストを作る。CustomRequest は URL から origin（スキーム+ホスト+ポート）を取り出す。
class CapturingValve extends BaseValve {
  invoke(input: CustomRequest, output: CustomResponse): Promise<void> {
    void input;
    void output;
    return Promise.resolve();
  }
}

function routable(url?: string): CustomRequest {
  return new CustomRequest({
    url: url ?? '',
    method: 'GET',
    headers: {},
    streamResponse: false,
  });
}

describe('ProxyValve', () => {
  // 【補足】迂回（bypass）対象でない origin なら、resolve() が返したプロキシ URL がリクエストに設定される。
  it('applies the proxy resolved for the input origin', async () => {
    const input = routable('https://api.example.test/v1');
    const proxyInstance = {
      resolve: () => 'http://proxy.test:8080',
      bypass: () => false,
      set: () => {},
    } as unknown as ProxyInstance;
    const valve = new ProxyValve(proxyInstance);
    valve.setNext(new CapturingValve());
    const output = CustomResponse.initial();

    await valve.invoke(input, output);
    expect(input.origin).toBe('https://api.example.test');
    expect(input.proxy).toBe('http://proxy.test:8080');
  });

  // 【補足】origin が無い（接続先が未確定の）リクエストはプロキシを判定できないので、何も設定せず後続へ渡す。
  it('passes through an input without an origin', async () => {
    const input = routable('');
    const proxyInstance = {
      resolve: () => 'http://proxy.test:8080',
      bypass: () => false,
      set: () => {},
    } as unknown as ProxyInstance;
    const valve = new ProxyValve(proxyInstance);
    valve.setNext(new CapturingValve());
    const output = CustomResponse.initial();

    await valve.invoke(input, output);
    expect(input.origin).toBeUndefined();
    expect(input.proxy).toBeUndefined();
  });

  // 【補足】bypass() には URL 全体ではなく origin（パス /v1 を除いた部分）が渡される。
  // bypass が true（NO_PROXY 等で直結すべき宛先）ならプロキシは設定されない。
  it('uses the origin only to evaluate bypass policy', async () => {
    const input = routable('https://direct.example.test/v1');
    let bypassOrigin: string | undefined;
    const proxyInstance = {
      resolve: () => 'http://proxy.test:8080',
      bypass: (origin: string) => {
        bypassOrigin = origin;
        return true;
      },
      set: () => {},
    } as unknown as ProxyInstance;
    const valve = new ProxyValve(proxyInstance);
    valve.setNext(new CapturingValve());

    await valve.invoke(input, CustomResponse.initial());
    expect(bypassOrigin).toBe('https://direct.example.test');
    expect(input.proxy).toBeUndefined();
  });
});
