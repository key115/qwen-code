/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Qoder パイプラインに流すリクエスト型 QoderRequest と、そのビルダー QoderRequestBuilder。
// 共通の CustomRequest（URL・メソッド・ヘッダー・本文・タイムアウト等）に、Qoder 固有の
// 「ログイン必須フラグ」「セッション ID」「ターン（リクエストセット）ID」を追加する。
// 生成は impl/models/models.ts・impl/inference/inference.ts、読み取りは pipeline/valve/authValve.ts と attributionValve.ts。

import {
  CustomRequest,
  type CreateCustomRequestOptions,
} from '../../../../client/request/customRequest.js';
import { CustomRequestBuilder } from '../../../../client/request/customRequestBuilder.js';

/** Data-only construction input for {@link QoderRequest}. （{@link QoderRequest} を生成するためのデータのみの入力。） */
export interface CreateQoderRequestOptions extends CreateCustomRequestOptions {
  /** Reject the request locally unless a Qoder account is connected. （Qoder アカウントが接続されていなければ、送信前にローカルで拒否する。） */
  readonly requireLogin?: boolean;
  /** Stable host session id; becomes `X-Session-Id`. （ホストセッションごとに固定の ID。`X-Session-Id` ヘッダーになる。） */
  readonly sessionId?: string;
  /** Stable user-turn id; becomes `X-Request-Set-Id`. （ユーザーターンごとに固定の ID。`X-Request-Set-Id` ヘッダーになる。） */
  readonly requestSetId?: string;
}

/**
 * Qoder 出站请求：在通用 HTTP 请求之上声明登录门禁与会话归因，
 * 由 Qoder 管线的鉴权/归因阀门读取，不进入请求体。
 *
 * 日本語
 * Qoder の出站リクエスト: 汎用 HTTP リクエストの上に、ログイン門番とセッション帰属情報を宣言する。
 * これらは Qoder パイプラインの認証/帰属バルブが読み取るもので、リクエスト本文には入らない。
 */
export class QoderRequest extends CustomRequest {
  private readonly _requireLogin: boolean;
  private readonly _sessionId?: string;
  private readonly _requestSetId?: string;

  constructor(options: CreateQoderRequestOptions) {
    super(options);
    this._requireLogin = options.requireLogin ?? false;
    // 【補足】空白だけの ID は「未指定」として扱う（`||` は空文字列も偽とみなすため undefined になる）。
    this._sessionId = options.sessionId?.trim() || undefined;
    this._requestSetId = options.requestSetId?.trim() || undefined;
  }

  get requireLogin(): boolean {
    return this._requireLogin;
  }

  get sessionId(): string | undefined {
    return this._sessionId;
  }

  get requestSetId(): string | undefined {
    return this._requestSetId;
  }
}

/** Fluent builder for a standalone {@link QoderRequest} declaration. （単独の {@link QoderRequest} を宣言するためのメソッドチェーン型ビルダー。） */
// 【補足】Java のビルダーパターンと同じ。QoderRequestBuilder.builder().operation(...).path(...).origin(...).requireLogin().build() のように使う（impl/models/models.ts 参照）。
// 各メソッドが `this` 型を返すので、親クラスのメソッドを呼んだ後も QoderRequestBuilder として連鎖できる。
export class QoderRequestBuilder extends CustomRequestBuilder {
  private _requireLogin = false;
  private _sessionId?: string;
  private _requestSetId?: string;

  private constructor() {
    super();
  }

  static override builder(): QoderRequestBuilder {
    return new QoderRequestBuilder();
  }

  requireLogin(): this {
    this._requireLogin = true;
    return this;
  }

  session(sessionId: string | undefined): this {
    this._sessionId = sessionId;
    return this;
  }

  requestSet(requestSetId: string | undefined): this {
    this._requestSetId = requestSetId;
    return this;
  }

  override build(): QoderRequest {
    const options = this.buildOptions();
    // 【補足】送信先が決まらないリクエストは作れないので、URL かパスのどちらも無ければ即エラーにする。
    if (!options.url && options.path === undefined) {
      throw new Error(
        'QoderRequestBuilder: build() requires a URL or path before building',
      );
    }
    return new QoderRequest({
      ...options,
      requireLogin: this._requireLogin,
      ...(this._sessionId !== undefined
        ? { sessionId: this._sessionId }
        : {}),
      ...(this._requestSetId !== undefined
        ? { requestSetId: this._requestSetId }
        : {}),
    });
  }
}
