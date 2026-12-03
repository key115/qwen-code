/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: パイプラインの認証段の一つ ApiKeyValve。ApiKeyResolver（auth/apiKeyResolver.ts）から
// API キーを取り、CustomRequest.applyApiKeyToken() でヘッダー（既定 x-api-key、Gemini は x-goog-api-key）に載せる。
// pipeline/outboundPipelineFactory.ts で bearer バルブの直後に 'api-key' として登録される。
import type { CustomRequest } from '../../request/customRequest.js';
import type { CustomResponse } from '../../response/customResponse.js';
import type { ApiKeyResolver } from '../../../auth/apiKeyResolver.js';
import { BaseValve } from './valve.js';

/**
 * Places the resolver's API key onto the request, omitting missing values.
 *
 * Pure executor like BearerValve: it never decides which auth mode applies,
 * the resolver does — an undefined key leaves the request untouched.
 *
 * 日本語
 * リゾルバーが返す API キーをリクエストに載せる。値が無ければ何もしない。
 *
 * BearerValve と同じく純粋な実行役: どの認証方式を使うかはこのバルブではなくリゾルバーが決める。
 * キーが undefined ならリクエストは変更されない。
 */
export class ApiKeyValve extends BaseValve {
  constructor(private readonly apiKeyResolver: ApiKeyResolver) {
    super();
  }

  async invoke(input: CustomRequest, output: CustomResponse): Promise<void> {
    // 【補足】リクエストが requireApiKey=false（例: provider/custom/request.ts のサードパーティ向け送信）なら
    // リゾルバーを呼ばない。`getApiKeyHeader?.()` はメソッドが未実装なら undefined になり、`??` で既定値に落ちる。
    let token: string | undefined;
    if (input.requireApiKey) {
      token = this.apiKeyResolver.getApiKey();
    }
    if (token !== undefined && token !== '') {
      input.applyApiKeyToken(
        token,
        this.apiKeyResolver.getApiKeyHeader?.() ?? 'x-api-key',
      );
    }
    // 【補足】次のバルブへ処理を渡す。ApiKeyValve は終端ではないので next は必ず存在する前提（`!`）。
    await this.getNext()!.invoke(input, output);
  }
}
