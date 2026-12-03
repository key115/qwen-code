/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Authorization: Bearer ヘッダーを付与する認証バルブ BearerValve。
// BearerResolver（auth/bearerResolver.ts）からトークンを取得し、401 応答時には refreshBearer() で
// 1 回だけトークンを更新して後続バルブを再実行する。
// outboundPipelineFactory.ts で endpoint の直後に 'bearer' として登録される。
import type { CustomRequest } from '../../request/customRequest.js';
import type { CustomResponse } from '../../response/customResponse.js';
import type { BearerResolver } from '../../../auth/bearerResolver.js';
import { BaseValve } from './valve.js';

/**
 * Resolves the declared bearer credential onto the Authorization header.
 *
 * A pure executor: it places whatever token the bearer resolver reports,
 * without inspecting the login state. Missing or empty tokens are skipped
 * so unauthenticated pipelines fall through to transport untouched.
 *
 * A resolver that exposes `refreshBearer` may renew once when the peer
 * answers HTTP 401; the next valves are re-run so the retried send carries
 * the fresh credential. The rejected body is cancelled first.
 *
 * 日本語
 * 宣言された Bearer 資格情報を解決して Authorization ヘッダーに設定する。
 *
 * 純粋な実行役: ログイン状態は調べず、リゾルバーが返したトークンをそのまま載せる。
 * トークンが無いか空なら何もしないので、認証なしのパイプラインはそのまま transport まで素通りする。
 *
 * リゾルバーが `refreshBearer` を持つ場合、相手が HTTP 401 を返したら 1 回だけ更新できる。
 * その際は後続バルブを再実行し、再送が新しい資格情報を運ぶようにする。拒否された応答本文は先にキャンセルする。
 */
export class BearerValve extends BaseValve {
  constructor(private readonly bearerResolver: BearerResolver) {
    super();
  }

  async invoke(input: CustomRequest, output: CustomResponse): Promise<void> {
    // 【補足】手順:
    //   1. requireBearer なら非同期版（あれば優先）または同期版でトークンを取得。
    //   2. リクエストに bearerLiteral（呼び出し側が直接指定したトークン）があればそれで上書き。
    //   3. 空でなければヘッダーに設定して後続バルブを実行。
    //   4. 応答が 401 かつ literal 指定でなく refreshBearer があれば、拒否されたトークンを渡して更新し、
    //      古い応答本文をキャンセル（接続資源の解放）してから後続バルブをもう一度実行する。
    // 【補足】HTTP 401 は例外ではなく output.raw.status で判定する点に注意（fetch はエラーステータスでも reject しない）。
    let token: string | undefined;
    if (input.requireBearer) {
      token = this.bearerResolver.getBearerAsync
        ? await this.bearerResolver.getBearerAsync()
        : this.bearerResolver.getBearer();
    }
    if (input.bearerLiteral) token = input.bearerLiteral;
    if (token !== undefined && token !== '') input.applyBearerToken(token);
    await this.getNext()!.invoke(input, output);
    if (
      output.raw?.status !== 401 ||
      input.bearerLiteral ||
      !this.bearerResolver.refreshBearer
    ) {
      return;
    }
    const refused = output.raw;
    const fresh = await this.bearerResolver.refreshBearer(token);
    if (fresh === undefined || fresh === '') return;
    await refused.body?.cancel().catch(() => undefined);
    input.applyBearerToken(fresh);
    await this.getNext()!.invoke(input, output);
  }
}
