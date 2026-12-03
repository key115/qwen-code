/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { Transport } from '../../transport/transport.js';
import { CustomRequest } from '../../request/customRequest.js';
import { CustomResponse } from '../../response/customResponse.js';
import { TransportValve } from './transportValve.js';

// 【補足】このファイルの役割: transportValve.ts の TransportValve（パイプライン終端で、リクエストのプロトコルに対応する
// Transport 実装へ実際の送信を任せるバルブ）の単体テスト。本番では `{ http: new HttpTransport() }` が渡される。
//
// 【補足】RecordingTransport は実際の通信をせず、受け取ったリクエストの x-seen ヘッダーを記録し、
// 指定のステータスで空の応答を返すテスト用 Transport。前段のバルブが整えたリクエストがそのまま届くかを確認できる。
class RecordingTransport implements Transport {
  seen?: string;

  constructor(
    private readonly status: number,
    private readonly protocol = 'test',
  ) {}

  async invoke(request: CustomRequest, output: CustomResponse): Promise<void> {
    this.seen = request.headers['x-seen'];
    output.raw = new Response(null, { status: this.status });
  }

  /** The registry key this transport answers to. （この Transport が対応する登録キー。） */
  get key(): string {
    return this.protocol;
  }
}

function request(): CustomRequest {
  return new CustomRequest({
    url: 'test://request',
    method: 'GET',
    headers: { 'x-seen': 'prepared request' },
    streamResponse: false,
  });
}

describe('TransportValve', () => {
  // 【補足】CustomRequest.protocol は現状 URL に関係なく常に 'http' を返すため、`{ http: transport }` が選ばれ、
  // リクエストが渡されて応答が出力に書き込まれる（URL の test:// はダミー）。
  it('delegates the request to the protocol transport', async () => {
    const transport = new RecordingTransport(200);
    const valve = new TransportValve({ http: transport });
    const output = CustomResponse.initial();

    await valve.invoke(request(), output);

    expect(transport.seen).toBe('prepared request');
    expect(output.raw!.status).toBe(200);
  });

  // 【補足】該当プロトコルの Transport が登録されていなければ、送信できないので明示的なエラーにする。
  it('rejects an unsupported protocol', async () => {
    const valve = new TransportValve({});

    await expect(
      valve.invoke(request(), CustomResponse.initial()),
    ).rejects.toThrow('Unsupported transport protocol: http');
  });
});
