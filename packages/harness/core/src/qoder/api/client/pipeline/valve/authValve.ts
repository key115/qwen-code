/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Qoder パイプラインの先頭に置く認証バルブ。リクエストごとにアクセストークンを取得して
// `Authorization: Bearer <token>` を付け、401 Unauthorized が返ったら 1 度だけトークンを強制更新して再送する。
// トークンの取得元（QoderTokenProvider）の本番実装は token-manager.ts の QoderTokenManager。
// outboundPipelineFactory.ts の buildQoderOutboundPipeline() で 'auth' として最初に追加される。

import { ClientError } from '../../../../../client/clientError.js';
import { BaseValve } from '../../../../../client/pipeline/valve/valve.js';
import { QoderOAuthError } from '../../../oauth-client.js';
import type { QoderRequest } from '../../request/qoderRequest.js';
import type { QoderResponse } from '../../response/qoderResponse.js';

/** Minimal token source; `QoderTokenManager` satisfies this shape. （最小限のトークン供給元。`QoderTokenManager` はこの形を満たす。） */
export interface QoderTokenProvider {
  getAccessToken(options?: { forceRefresh?: boolean }): Promise<string>;
  /** Drop any cached account so the next read observes a login/refresh. （キャッシュ済みのアカウント情報を捨て、次回の読み取りでログイン/更新の結果が反映されるようにする。） */
  invalidate?(): void;
}

/**
 * Head-of-chain login gate and bearer stage.
 *
 * The token is pulled at request time, so a refresh in another stage or
 * process is observed without rebuilding the client. A 401 cancels the failed
 * body, forces one refresh, and re-runs the rest of the chain once.
 *
 * 日本語
 * チェーン先頭のログイン門番（login gate）兼 Bearer 付与の段。
 * トークンはリクエストの時点で取りに行くので、別の段や別プロセスでトークンが更新されても
 * クライアントを作り直さずに反映される。401 を受けたら失敗した本文を破棄し、トークンを 1 回強制更新して、
 * 後続のチェーンを 1 回だけ再実行する。
 * 【補足】処理の流れ:
 * 1. getAccessToken() でトークン取得（失敗したら toRequestError() で分かりやすいエラーに変換）。
 * 2. Bearer ヘッダーを付けて次段以降（resilience → … → transport）を実行。
 * 3. 401 以外ならそのまま終了。401 なら応答本文をキャンセルして接続を解放し、response.raw を消す。
 * 4. forceRefresh: true でトークンを更新し、もう一度だけ次段以降を実行する（無限ループを防ぐため 1 回限り）。
 */
export class QoderAuthValve extends BaseValve {
  constructor(private readonly tokens: QoderTokenProvider) {
    super();
  }

  async invoke(request: QoderRequest, response: QoderResponse): Promise<void> {
    let token: string;
    try {
      token = await this.tokens.getAccessToken();
    } catch (error) {
      throw this.toRequestError(request, error);
    }

    request.applyBearerToken(token);
    await this.getNext()!.invoke(request, response);
    if (response.raw?.status !== 401) {
      return;
    }

    // 【補足】読まない本文ストリームは cancel しないと接続が解放されない。cancel 自体の失敗は無視する。
    await response.raw.body?.cancel().catch(() => {});
    response.raw = undefined;
    let refreshed: string;
    try {
      refreshed = await this.tokens.getAccessToken({ forceRefresh: true });
    } catch (error) {
      throw this.toRequestError(request, error);
    }
    request.applyBearerToken(refreshed);
    await this.getNext()!.invoke(request, response);
  }

  // 【補足】ログイン必須のリクエスト（requireLogin）で、リフレッシュトークンが無効（OAuth の invalid_grant＝未ログイン・失効）の場合だけ、
  // code: 'auth_required' の ClientError に変換する。呼び出し側はこの code を見て「ログインしてください」と案内できる。
  // それ以外のエラーはそのまま投げ直す。
  private toRequestError(request: QoderRequest, error: unknown): unknown {
    if (
      request.requireLogin &&
      error instanceof QoderOAuthError &&
      error.code === 'invalid_grant'
    ) {
      return new ClientError(
        `${request.operation}: request requires a logged-in Qoder account`,
        {
          operation: request.operation,
          code: 'auth_required',
          cause: error,
        },
      );
    }
    return error;
  }
}
