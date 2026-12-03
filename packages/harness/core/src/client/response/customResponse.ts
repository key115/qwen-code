/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 出站パイプラインの「出力側」オブジェクト CustomResponse。
// TransportValve（HttpTransport）が fetch の生 Response を raw に入れ、ResilienceValve が確定した
// 読み取り制御値（maxBytes・各ストリーミング期限）を書き込む。利用側はこれを通して上限付きの本文読み取り
// （bytes/json）や SSE イベントの消費（sse）を行える。
// 生成: pipeline/outboundPipelineFactory.ts が CustomResponse.initial をパイプラインの初期出力ファクトリーとして渡す。
// 【補足】impl/inference/inferenceSse.ts は raw と bodyIdleTimeoutMs だけを取り出し、SSE 解析は
// protocol/provider/sse-client.ts で行っている（このクラスの sse() は使っていない）。
import { DEFAULT_MAX_RESPONSE_BYTES } from '../request/customRequest.js';
import { readBoundedResponseBody } from '../utils/bytesUtils.js';
import { decodeResponseBody } from '../utils/jsonUtils.js';
import { streamSse, type SseEvent } from '../utils/sseUtils.js';

// 【補足】ダウンロード（本文読み取り）の既定上限。リクエスト側の既定（256 MiB）と同じ値。
export const DEFAULT_MAX_DOWNLOAD_BYTES = DEFAULT_MAX_RESPONSE_BYTES;

/** 通用 HTTP 响应的构造选项。 （汎用 HTTP 応答の生成オプション。） */
export interface CreateCustomResponseOptions {
  readonly raw?: Response;
  readonly operation?: string;
  readonly requestId?: string;
  readonly maxBytes?: number;
  readonly streamResponse?: boolean;
  readonly firstPayloadTimeoutMs?: number;
  readonly bodyIdleTimeoutMs?: number;
  readonly resetTimeoutOnStreamActivity?: boolean;
}

/** 出站管线填充的 HTTP 响应，提供有界读取、JSON 解码及 SSE 消费。 （出站パイプラインが中身を埋める HTTP 応答。上限付き読み取り・JSON デコード・SSE 消費を提供する。） */
export class CustomResponse {
  protected _raw: Response | undefined;
  protected _operation = '';
  protected _requestId = '';
  protected _maxBytes = DEFAULT_MAX_DOWNLOAD_BYTES;
  protected _streamResponse = false;
  protected _firstPayloadTimeoutMs?: number;
  protected _bodyIdleTimeoutMs?: number;
  protected _resetTimeoutOnStreamActivity = false;

  // 【補足】引数なしなら空の応答（パイプラインの初期出力）を作る。フィールド初期化子の既定値がそのまま使われる。
  constructor(options?: CreateCustomResponseOptions) {
    if (!options) return;
    this._raw = options.raw;
    this._operation = options.operation ?? '';
    this._requestId = options.requestId || '';
    this._maxBytes = options.maxBytes ?? DEFAULT_MAX_DOWNLOAD_BYTES;
    this._streamResponse = options.streamResponse ?? false;
    this._firstPayloadTimeoutMs = options.firstPayloadTimeoutMs;
    this._bodyIdleTimeoutMs = options.bodyIdleTimeoutMs;
    this._resetTimeoutOnStreamActivity =
      options.resetTimeoutOnStreamActivity ?? false;
  }

  get raw(): Response | undefined {
    return this._raw;
  }

  set raw(value: Response | undefined) {
    this._raw = value;
  }

  get operation(): string {
    return this._operation;
  }

  set operation(value: string) {
    this._operation = value;
  }

  // 【補足】サーバーが返すリクエスト ID のヘッダー候補。サブクラスでプロバイダー固有の名前に差し替えられる。
  protected get requestIdHeaderNames(): readonly string[] {
    return ['x-request-id', 'request-id'];
  }

  // 【補足】応答ヘッダーにリクエスト ID があればそれを優先し、無ければ生成時に与えられた ID を返す。
  get requestId(): string {
    for (const name of this.requestIdHeaderNames) {
      const requestId = this._raw?.headers.get(name);
      if (requestId !== undefined && requestId !== null) return requestId;
    }
    return this._requestId;
  }

  set requestId(value: string) {
    this._requestId = value;
  }

  get maxBytes(): number {
    return this._maxBytes;
  }

  set maxBytes(value: number) {
    this._maxBytes = value;
  }

  get streamResponse(): boolean {
    return this._streamResponse;
  }

  set streamResponse(value: boolean) {
    this._streamResponse = value;
  }

  get firstPayloadTimeoutMs(): number | undefined {
    return this._firstPayloadTimeoutMs;
  }

  set firstPayloadTimeoutMs(value: number | undefined) {
    this._firstPayloadTimeoutMs = value;
  }

  get bodyIdleTimeoutMs(): number | undefined {
    return this._bodyIdleTimeoutMs;
  }

  set bodyIdleTimeoutMs(value: number | undefined) {
    this._bodyIdleTimeoutMs = value;
  }

  get resetTimeoutOnStreamActivity(): boolean {
    return this._resetTimeoutOnStreamActivity;
  }

  set resetTimeoutOnStreamActivity(value: boolean) {
    this._resetTimeoutOnStreamActivity = value;
  }

  // 【補足】status / headers / 読み取り系は raw が設定済み（送信完了後）である前提で `!` を使っている。
  // 送信前に呼ぶと TypeError になる。
  get status(): number {
    return this._raw!.status;
  }

  get headers(): Headers {
    return this._raw!.headers;
  }

  // 【補足】パイプラインの初期出力ファクトリー。メソッド参照（CustomResponse.initial）として渡しても
  // this を使わない static メソッドなので安全に呼べる。
  static initial(): CustomResponse {
    return new CustomResponse();
  }

  // 【補足】本文を上限付きで読み、JSON としてデコードする。map を渡すと検証・変換関数を適用できる
  // （渡さない場合は `as T` の型キャストのみで実行時の検証はない）。
  async json<T>(map?: (json: unknown) => T): Promise<T> {
    const decoded = decodeResponseBody(await this.readText(), this._operation);
    return map ? map(decoded) : (decoded as T);
  }

  bytes(): Promise<Uint8Array> {
    return this.readBody();
  }

  // 【補足】maxBytes を超えると utils/bytesUtils.ts の readBoundedResponseBody() が RESPONSE_TOO_LARGE の ClientError を投げる。
  protected readBody(): Promise<Uint8Array> {
    return readBoundedResponseBody(this._raw!, this._maxBytes, this._operation);
  }

  protected async readText(): Promise<string> {
    return new TextDecoder().decode(await this.readBody());
  }

  // 【補足】SSE イベントを 1 件ずつ返す非同期ジェネレーター。初回ペイロード期限・アイドル期限・活動時リセットの
  // 設定は ResilienceValve が確定させた値を使う（解析は utils/sseUtils.ts の streamSse()）。
  async *sse(): AsyncGenerator<SseEvent> {
    yield* streamSse(this._raw!, this._operation, {
      firstPayloadTimeoutMs: this._firstPayloadTimeoutMs,
      bodyIdleTimeoutMs: this._bodyIdleTimeoutMs,
      resetTimeoutOnStreamActivity: this._resetTimeoutOnStreamActivity,
    });
  }
}
