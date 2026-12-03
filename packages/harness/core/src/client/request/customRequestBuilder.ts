/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CustomRequest をメソッドチェーンで組み立てるビルダー CustomRequestBuilder
// （Java の Builder パターンと同じ）。各メソッドは値を保持して `this` を返し、最後に build() で CustomRequest を生成する。
// 主な呼び出し元: impl/inference/inferenceSse.ts の streamFrames()
// （`.post(path).headers(...).body(...).signal(...).stream().build()`）。
// 【補足】戻り値型 `this` は「実際に呼ばれたインスタンスの型」を表すため、サブクラスでチェーンしても型がサブクラスのまま保たれる。
import {
  CustomRequest,
  type CreateCustomRequestOptions,
} from './customRequest.js';
import { ClientError } from '../clientError.js';
import type { EndpointType } from '../endpoint/endpoint.js';
import type { ResolvedIp } from '../ip/ipResolver.js';
import { setHeaderIfMissing } from '../utils/headerUtils.js';

/** 链式声明一个独立的 CustomRequest。 （メソッドチェーンで独立した CustomRequest を 1 つ宣言する。） */
export class CustomRequestBuilder {
  protected _operation = '';
  protected _endpointType?: EndpointType;
  protected _origin?: string;
  protected _ips?: readonly ResolvedIp[];
  protected _ip?: string;
  protected _path?: string;
  protected _query?: Record<string, string>;
  protected _bearerLiteral?: string;
  protected _requestId?: string;
  protected _resetTimeoutOnStreamActivity?: boolean;
  protected _captureErrorBody = false;
  protected _maxResponseBytes?: number;
  protected _idempotent?: boolean;
  protected _maxAttempts?: number;
  protected _minRouteAttemptMs?: number;
  protected _firstPayloadTimeoutMs?: number;
  protected _addressFailover?: boolean;
  protected _preRequestAddressFailover?: boolean;
  protected _sensitivePathTemplate?: string;
  protected _redirect?: RequestRedirect;
  protected _url?: string;
  protected _method = 'GET';
  protected _headers: Record<string, string> = {};
  protected _body?: BodyInit;
  protected _signal?: AbortSignal;
  protected _proxy?: string;
  protected _connectTimeoutMs?: number;
  protected _responseHeadersTimeoutMs?: number;
  protected _requestTimeoutMs?: number;
  protected _bodyIdleTimeoutMs?: number;
  protected _streamResponse = false;
  protected _requireBearer?: boolean;
  protected _requireApiKey?: boolean;

  // 【補足】コンストラクターを protected にし、生成は static builder() 経由に限定している（サブクラスからは継承可能）。
  protected constructor() {}

  static builder(): CustomRequestBuilder {
    return new CustomRequestBuilder();
  }

  url(url: string): this {
    this._url = url;
    return this;
  }

  // 【補足】get/post/put/delete/patch は HTTP メソッドの設定と（任意で）URL の設定を兼ねる糖衣メソッド。
  // url には絶対 URL も、EndpointValve が後で origin を補う相対パス（例: '/chat/completions'）も渡せる。
  get(url?: string): this {
    return this.verb('GET', url);
  }

  post(url?: string): this {
    return this.verb('POST', url);
  }

  put(url?: string): this {
    return this.verb('PUT', url);
  }

  delete(url?: string): this {
    return this.verb('DELETE', url);
  }

  patch(url?: string): this {
    return this.verb('PATCH', url);
  }

  method(method: string): this {
    this._method = method;
    return this;
  }

  body(body: BodyInit): this {
    this._body = body;
    return this;
  }

  headers(headers: Readonly<Record<string, string>>): this {
    for (const [name, value] of Object.entries(headers)) {
      this.header(name, value);
    }
    return this;
  }

  // 【補足】ヘッダー名の大文字小文字を区別せずに上書きする（CustomRequest.setHeader と同じ規則）。
  header(name: string, value: string): this {
    const normalizedName = name.toLowerCase();
    for (const existingName of Object.keys(this._headers)) {
      if (existingName.toLowerCase() === normalizedName) {
        delete this._headers[existingName];
      }
    }
    this._headers[name] = value;
    return this;
  }

  signal(signal: AbortSignal | undefined): this {
    this._signal = signal;
    return this;
  }

  proxy(url: string): this {
    this._proxy = url;
    return this;
  }

  // 【補足】以下のタイムアウト類（単位ミリ秒）は「宣言」にすぎず、ResilienceValve がプリセットと合成して最終値を決める。
  // timeout() は旧来の全体タイムアウト（requestTimeoutMs）で、応答ヘッダー期限の代わりとして扱われる。
  connectTimeout(milliseconds: number): this {
    this._connectTimeoutMs = milliseconds;
    return this;
  }

  responseHeadersTimeout(milliseconds: number): this {
    this._responseHeadersTimeoutMs = milliseconds;
    return this;
  }

  timeout(milliseconds: number): this {
    this._requestTimeoutMs = milliseconds;
    return this;
  }

  bodyIdleTimeout(milliseconds: number): this {
    this._bodyIdleTimeoutMs = milliseconds;
    return this;
  }

  requireBearer(require: boolean): this {
    this._requireBearer = require;
    return this;
  }

  requireApiKey(require: boolean): this {
    this._requireApiKey = require;
    return this;
  }

  // 【補足】応答をストリーミング（SSE 等）として扱うと宣言する。再送なし・初回ペイロード期限などの SSE プリセットが選ばれる。
  stream(): this {
    this._streamResponse = true;
    return this;
  }

  // 【補足】URL も path も無ければ送信先が決まらないので例外（メッセージは「build() 前に URL かパスを指定する必要がある」）。
  build(): CustomRequest {
    if (!this._url && this._path === undefined) {
      throw new Error('CustomRequestBuilder：build() 前必须提供 URL 或路径');
    }
    return new CustomRequest(this.buildOptions());
  }

  protected verb(method: string, url?: string): this {
    this._method = method;
    if (url !== undefined) {
      this._url = url;
    }
    return this;
  }

  operation(name: string): this {
    this._operation = name;
    return this;
  }

  endpoint(type: EndpointType): this {
    this._endpointType = type;
    return this;
  }

  origin(origin: string): this {
    this._origin = origin;
    return this;
  }

  ips(ips: readonly ResolvedIp[]): this {
    this._ips = ips;
    return this;
  }

  ip(ip: string): this {
    this._ip = ip;
    return this;
  }

  path(path: string): this {
    this._path = path;
    return this;
  }

  query(query: Record<string, string>): this {
    this._query = query;
    return this;
  }

  // 【補足】値を JSON 文字列化して本文にし、Content-Type が未設定なら application/json を付ける。
  json(json: unknown): this {
    this._body = JSON.stringify(json);
    setHeaderIfMissing(this._headers, 'Content-Type', 'application/json');
    return this;
  }

  /** Inject the active bearer credential reported by the BearerResolver. （BearerResolver が報告する現在の bearer 資格情報を注入するよう指定する。※CustomRequest 側で requireBearer は既定 true なので、明示的な false を打ち消す用途。） */
  withBearerToken(): this {
    this._requireBearer = true;
    return this;
  }

  // 【補足】リゾルバーを使わず、このトークンを固定で使う（BearerValve は 401 時のリフレッシュも行わない）。
  withBearerTokenLiteral(token: string): this {
    this._bearerLiteral = token;
    return this;
  }

  requestId(id: string): this {
    this._requestId = id;
    return this;
  }

  resetTimeoutOnStreamActivity(enabled: boolean): this {
    this._resetTimeoutOnStreamActivity = enabled;
    return this;
  }

  idempotent(value: boolean): this {
    this._idempotent = value;
    return this;
  }

  maxAttempts(count: number): this {
    this._maxAttempts = count;
    return this;
  }

  minRouteAttempt(milliseconds: number): this {
    this._minRouteAttemptMs = milliseconds;
    return this;
  }

  firstPayloadTimeout(milliseconds: number): this {
    this._firstPayloadTimeoutMs = milliseconds;
    return this;
  }

  addressFailover(enabled: boolean): this {
    this._addressFailover = enabled;
    return this;
  }

  preRequestAddressFailover(enabled: boolean): this {
    this._preRequestAddressFailover = enabled;
    return this;
  }

  /** Keep the body of a non-2xx response on the thrown ClientError. （2xx 以外の応答本文を、投げる ClientError に保持する。） */
  captureErrorBody(): this {
    this._captureErrorBody = true;
    return this;
  }

  // 【補足】上限は安全な正の整数（Number.isSafeInteger）でなければ即座に ClientError を投げる（ビルド時の入力検証）。
  maxResponseBytes(bytes: number): this {
    if (!Number.isSafeInteger(bytes) || bytes <= 0)
      throw new ClientError('Response byte limit must be a positive integer');
    this._maxResponseBytes = bytes;
    return this;
  }

  sensitivePathTemplate(template: string): this {
    this._sensitivePathTemplate = template;
    return this;
  }

  redirect(policy: RequestRedirect): this {
    this._redirect = policy;
    return this;
  }

  // 【補足】保持した値を CreateCustomRequestOptions に詰め替える。サブクラスはこれをオーバーライドして項目を追加できる。
  // 未指定（undefined）の項目は CustomRequest のコンストラクター側で既定値が適用される。
  protected buildOptions(): CreateCustomRequestOptions {
    return {
      url: this._url ?? '',
      requireApiKey: this._requireApiKey,
      operation: this._operation,
      method: this._method,
      endpointType: this._endpointType,
      origin: this._origin,
      ips: this._ips,
      ip: this._ip,
      path: this._path,
      query: this._query,
      body: this._body,
      headers: this._headers,
      requireBearer: this._requireBearer,
      bearerLiteral: this._bearerLiteral,
      requestId: this._requestId,
      requestTimeoutMs: this._requestTimeoutMs,
      bodyIdleTimeoutMs: this._bodyIdleTimeoutMs,
      resetTimeoutOnStreamActivity: this._resetTimeoutOnStreamActivity,
      signal: this._signal,
      streamResponse: this._streamResponse,
      captureErrorBody: this._captureErrorBody,
      maxResponseBytes: this._maxResponseBytes,
      proxy: this._proxy,
      idempotent: this._idempotent,
      maxAttempts: this._maxAttempts,
      connectTimeoutMs: this._connectTimeoutMs,
      minRouteAttemptMs: this._minRouteAttemptMs,
      firstPayloadTimeoutMs: this._firstPayloadTimeoutMs,
      responseHeadersTimeoutMs: this._responseHeadersTimeoutMs,
      addressFailover: this._addressFailover,
      preRequestAddressFailover: this._preRequestAddressFailover,
      sensitivePathTemplate: this._sensitivePathTemplate,
      redirect: this._redirect,
    };
  }
}
