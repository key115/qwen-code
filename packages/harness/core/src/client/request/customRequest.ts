/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 出站パイプラインを流れる HTTP リクエストの可変な表現 CustomRequest。
// URL・メソッド・ヘッダー・本文・中断シグナルといった送信内容に加え、各バルブが読み書きする制御情報
// （端点 origin、プロキシ、直結 IP、各種タイムアウト、試行回数、冪等性、認証要否）を保持する。
// 生成: request/customRequestBuilder.ts（ビルダー）や provider/custom/request.ts（new CustomRequest(...)）。
// 書き換え: pipeline/valve/*（setOrigin / setIp / setProxy / applyBearerToken / timeouts のセッター）。
// 読み取り: transport/httpTransport.ts（最終的な url・headers・body・タイムアウトで fetch する）。
// 【補足】フィールドは `_` 付きの protected にし、get/set アクセサー（TypeScript のプロパティ構文。Java の getter/setter に相当し、
// 呼び出し側は request.maxAttempts = 1 のようにフィールド風に書ける）で公開している。セッターがあるのはバルブが書き換える項目のみ。
import { INFERENCE, type EndpointType } from '../endpoint/endpoint.js';
import type { ResolvedIp } from '../ip/ipResolver.js';
import { joinOriginPath } from '../utils/urlUtils.js';

// 【補足】バッファリングする応答本文の既定上限（256 MiB）。成功した SSE ストリームには適用されない（下記 maxResponseBytes 参照）。
export const DEFAULT_MAX_RESPONSE_BYTES = 256 * 1024 * 1024;

/** 链式请求声明支持的 HTTP 动词。 （チェーン形式のリクエスト宣言（CustomRequestBuilder）がサポートする HTTP メソッド。文字列リテラルのユニオン型で、Java の enum に近い。） */
export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH';

/** CustomRequest 的纯数据构造选项。 （CustomRequest を生成するための純粋なデータのオプション。） */
// 【補足】主なフィールド: operation=ログ用の操作名 / endpointType=端点解決キー / origin+path+query=URL を部品で指定する場合 /
// url=絶対 URL（または origin 未解決の相対パス）で指定する場合 / addressFailover・preRequestAddressFailover・
// minRouteAttemptMs=複数アドレス間のフェイルオーバー制御（harness 内では request/ 以外から読まれていない。同期元リポジトリ側の機能と思われる【推測】）。
export interface CreateCustomRequestOptions {
  operation?: string;
  endpointType?: EndpointType;
  origin?: string;
  path?: string;
  query?: Readonly<Record<string, string>>;
  requestId?: string;
  resetTimeoutOnStreamActivity?: boolean;
  idempotent?: boolean;
  maxAttempts?: number;
  minRouteAttemptMs?: number;
  firstPayloadTimeoutMs?: number;
  addressFailover?: boolean;
  preRequestAddressFailover?: boolean;
  /** Attach a non-2xx response body to the thrown error. （2xx 以外の応答本文を、投げるエラーに添付する。） */
  captureErrorBody?: boolean;
  /**
   * Bound buffered/decrypted control bodies; does not cap a successful SSE
   * stream. Defaults to {@link DEFAULT_MAX_RESPONSE_BYTES}.
   *
   * 日本語
   * バッファリング/復号する制御用の応答本文のサイズ上限。成功した SSE ストリームには上限をかけない。
   * 既定値は {@link DEFAULT_MAX_RESPONSE_BYTES}。
   */
  maxResponseBytes?: number;
  /**
   * Trusted, static path template used by every logging surface in
   * place of the concrete path, for requests whose URL embeds sensitive
   * resource names. Mirrors `sensitivePathTemplate` on the core server request.
   *
   * 日本語
   * URL に機密性のあるリソース名を含むリクエスト向けに、すべてのログ出力で具体的なパスの代わりに使う
   * 信頼済みの静的パステンプレート。core サーバーリクエストの `sensitivePathTemplate` と対応する。
   */
  sensitivePathTemplate?: string;
  url?: string;
  method: string;
  headers: Readonly<Record<string, string>>;
  body?: BodyInit;
  signal?: AbortSignal;
  proxy?: string;
  ip?: string;
  ips?: readonly ResolvedIp[];
  connectTimeoutMs?: number;
  responseHeadersTimeoutMs?: number;
  requestTimeoutMs?: number;
  bodyIdleTimeoutMs?: number;
  streamResponse: boolean;
  /** 向鉴权阀声明需要 bearer token；默认 true，凭证有无由 resolver 裁量。 （認証バルブに bearer トークンが必要だと宣言する。既定 true。実際に資格情報があるかはリゾルバーが判断する。） */
  requireBearer?: boolean;
  /** 请求级显式 bearer token，优先于 resolver。 （リクエスト単位で明示する bearer トークン。リゾルバーより優先される。） */
  bearerLiteral?: string;
  /** 向鉴权阀声明需要 API key；默认 true，凭证有无由 resolver 裁量。 （認証バルブに API キーが必要だと宣言する。既定 true。資格情報の有無はリゾルバーが判断する。） */
  requireApiKey?: boolean;
  /** Fetch redirect policy; unset keeps the fetch default. （fetch のリダイレクト方針。未設定なら fetch の既定（follow）のまま。） */
  redirect?: RequestRedirect;
}

/** SDK 已物化的 HTTP 请求，供出站管线读取和补充；各 client 请求继承扩展。 （SDK が具体化した HTTP リクエスト。出站パイプラインが読み取り・補完する。各クライアントのリクエストはこれを継承して拡張する。） */
export class CustomRequest {
  protected readonly _operation: string;
  protected readonly _endpointType: EndpointType;
  protected _origin?: string;
  protected _path?: string;
  protected _query?: Readonly<Record<string, string>>;
  protected readonly _requestId?: string;
  protected readonly _captureErrorBody: boolean;
  protected readonly _maxResponseBytes: number;

  protected _sensitivePathTemplate?: string;
  protected _idempotent?: boolean;
  protected _maxAttempts?: number;
  protected _minRouteAttemptMs?: number;
  protected _firstPayloadTimeoutMs?: number;
  protected _addressFailover?: boolean;
  protected _preRequestAddressFailover?: boolean;
  protected _resetTimeoutOnStreamActivity?: boolean;
  protected _bodyReplayable?: boolean;
  protected _url: string;
  protected readonly _method: string;
  protected _headers: Record<string, string>;
  protected _body?: BodyInit;
  protected readonly _signal?: AbortSignal;
  protected _proxy?: string;
  protected _ip?: string;
  protected _ips?: readonly ResolvedIp[];
  protected _connectTimeoutMs?: number;
  protected _responseHeadersTimeoutMs?: number;
  protected _requestTimeoutMs?: number;
  protected _bodyIdleTimeoutMs?: number;
  protected readonly _streamResponse: boolean;
  protected _requireBearer?: boolean;
  protected readonly _bearerLiteral?: string;
  protected readonly _requireApiKey: boolean;
  protected readonly _redirect?: RequestRedirect;

  constructor(options: CreateCustomRequestOptions) {
    this._url = options.url ?? '';
    this._method = options.method;
    this._headers = { ...options.headers };
    this._body = options.body;
    this._signal = options.signal;
    this._proxy = options.proxy;
    this._ip = options.ip;
    this._ips = options.ips;
    this._connectTimeoutMs = options.connectTimeoutMs;
    this._responseHeadersTimeoutMs = options.responseHeadersTimeoutMs;
    this._requestTimeoutMs = options.requestTimeoutMs;
    this._bodyIdleTimeoutMs = options.bodyIdleTimeoutMs;
    this._streamResponse = options.streamResponse;
    this._requireBearer = options.requireBearer ?? true;
    this._bearerLiteral = options.bearerLiteral;
    this._requireApiKey = options.requireApiKey ?? true;
    this._redirect = options.redirect;
    this._operation = options.operation ?? '';
    this._endpointType = options.endpointType ?? INFERENCE;
    this._origin = options.origin;
    this._path = options.path;
    this._query = options.query;
    this._requestId = options.requestId;
    this._captureErrorBody = options.captureErrorBody ?? false;
    this._maxResponseBytes =
      options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
    this._sensitivePathTemplate = options.sensitivePathTemplate;
    this._idempotent = options.idempotent;
    this._maxAttempts = options.maxAttempts;
    this._minRouteAttemptMs = options.minRouteAttemptMs;
    this._firstPayloadTimeoutMs = options.firstPayloadTimeoutMs;
    this._addressFailover = options.addressFailover;
    this._preRequestAddressFailover = options.preRequestAddressFailover;
    this._resetTimeoutOnStreamActivity = options.resetTimeoutOnStreamActivity;
  }

  // 【補足】TransportValve がトランスポート実装を選ぶキー。現状は常に 'http'。
  get protocol(): 'http' {
    return 'http';
  }

  // 【補足】URL の表現は 2 通り: (a) _path が未定義 → _url 文字列をそのまま使う（相対パスなら setOrigin で絶対化される）、
  // (b) _path が定義済み → origin + path + query から都度組み立てる。
  get url(): string {
    return this._path === undefined
      ? this._url
      : `${this._origin ?? ''}${this.pathWithQuery()}`;
  }

  /** url 为相对路径（端点阀未解析）时为 undefined。 （url が相対パス（端点バルブ未解決）のときは undefined。EndpointValve はこれで「事前指定 origin の有無」を判定する。） */
  get origin(): string | undefined {
    if (this._path !== undefined) return this._origin;
    try {
      return new URL(this._url).origin;
    } catch {
      return undefined;
    }
  }

  /** 端点解析键；无配置上下文的基类请求默认推理端点。 （端点解決のキー。設定コンテキストを持たない基底クラスのリクエストでは既定で推論端点（INFERENCE）。） */
  get endpointType(): EndpointType {
    return this._endpointType;
  }

  get method(): string {
    return this._method;
  }

  /** 含鉴权凭证，日志与诊断不得原样记录。 （認証資格情報を含むため、ログや診断にそのまま記録してはならない。） */
  get headers(): Readonly<Record<string, string>> {
    return this._headers;
  }

  get body(): BodyInit | undefined {
    return this._body;
  }

  get signal(): AbortSignal | undefined {
    return this._signal;
  }

  get proxy(): string | undefined {
    return this._proxy;
  }

  get ip(): string | undefined {
    return this._ip;
  }

  get ips(): readonly ResolvedIp[] | undefined {
    return this._ips;
  }

  get connectTimeoutMs(): number | undefined {
    return this._connectTimeoutMs;
  }

  set connectTimeoutMs(value: number | undefined) {
    this._connectTimeoutMs = value;
  }

  get responseHeadersTimeoutMs(): number | undefined {
    return this._responseHeadersTimeoutMs;
  }

  set responseHeadersTimeoutMs(value: number | undefined) {
    this._responseHeadersTimeoutMs = value;
  }

  get requestTimeoutMs(): number | undefined {
    return this._requestTimeoutMs;
  }

  get bodyIdleTimeoutMs(): number | undefined {
    return this._bodyIdleTimeoutMs;
  }

  set bodyIdleTimeoutMs(value: number | undefined) {
    this._bodyIdleTimeoutMs = value;
  }

  get streamResponse(): boolean {
    return this._streamResponse;
  }

  get redirect(): RequestRedirect | undefined {
    return this._redirect;
  }

  get requireBearer(): boolean | undefined {
    return this._requireBearer;
  }

  get bearerLiteral(): string | undefined {
    return this._bearerLiteral;
  }

  get requireApiKey(): boolean {
    return this._requireApiKey;
  }

  /** HTTP 标头名不区分大小写，覆盖时移除已有的同名项。 （HTTP ヘッダー名は大文字小文字を区別しないため、上書き時は大小違いの同名項目も削除する。） */
  setHeader(name: string, value: string): void {
    const normalizedName = name.toLowerCase();
    for (const existingName of Object.keys(this._headers)) {
      if (existingName.toLowerCase() === normalizedName) {
        delete this._headers[existingName];
      }
    }
    this._headers[name] = value;
  }

  setProxy(proxyUrl: string | undefined): void {
    this._proxy = proxyUrl;
  }

  /** 更新完整 URL 及其路径、查询参数投影。 （完全な URL を更新し、そこから origin・パス・クエリの分解表現も更新する。以降は (b) の表現になる。） */
  setUrl(value: string): void {
    const url = new URL(value);
    this._url = value;
    this._origin = url.origin;
    this._path = url.pathname;
    this._query = url.search
      ? Object.fromEntries(new URLSearchParams(url.search))
      : undefined;
  }

  setBody(body: BodyInit | undefined): void {
    this._body = body;
  }

  /** Pins one selected address for the transport while retaining the URL hostname. （URL のホスト名は保ったまま、トランスポートが接続するアドレスを 1 つに固定する。） */
  setIp(ip: string | undefined): void {
    this._ip = ip;
  }

  setIps(ips?: readonly ResolvedIp[]): void {
    this._ips = ips;
  }

  // 【補足】認証バルブ（BearerValve / ApiKeyValve）が呼ぶ。setHeader 経由なので既存の同名ヘッダーは置き換わる。
  applyBearerToken(token: string): void {
    this.setHeader('Authorization', `Bearer ${token}`);
  }

  applyApiKeyToken(
    token: string,
    header: 'x-api-key' | 'x-goog-api-key' = 'x-api-key',
  ): void {
    this.setHeader(header, token);
  }

  /**
   * 把解析出的 origin 前缀到相对路径 url 上；已是绝对 url 时幂等。
   * origin 可带路径（如 `https://host/v1`）：其尾部与相对路径开头重合的段
   * 不重复拼接，origin 已以整个相对路径结尾时直接使用 origin。
   *
   * 日本語
   * 解決した origin を相対パスの url の前に付ける。既に絶対 url なら何もしない（冪等）。
   * origin はパスを含んでもよい（例: `https://host/v1`）: その末尾と相対パスの先頭で重なる区間は重複して連結せず、
   * origin が相対パス全体で終わっている場合は origin をそのまま使う（結合処理は utils/urlUtils.ts の joinOriginPath()）。
   * 【補足】(a) の表現では一度絶対化すると setOrigin(undefined) では元に戻らない（EndpointValve の finally での
   * リセットは (b) の表現でのみ効く）。
   */
  setOrigin(origin: string | undefined): void {
    if (this._path !== undefined) {
      this._origin = origin;
    } else if (origin !== undefined && this.origin === undefined) {
      this._url = joinOriginPath(origin, this._url);
    }
  }

  get operation(): string {
    return this._operation;
  }

  /** The raw sensitive template, when the concrete path must not reach diagnostics. （具体的なパスを診断情報に出してはならない場合の、元の機密用テンプレート。） */
  get sensitivePathTemplate(): string | undefined {
    return this._sensitivePathTemplate;
  }

  /** The path safe to write into logs. （ログに書いても安全なパス。テンプレートがあればそれを、無ければ実際のパスを返す。） */
  get logPath(): string {
    return this._sensitivePathTemplate ?? this.path;
  }

  // 【補足】以下の idempotent〜resetTimeoutOnStreamActivity は、呼び出し側の宣言値を ResilienceValve が確定値で上書きする項目。
  get idempotent(): boolean | undefined {
    return this._idempotent;
  }

  set idempotent(value: boolean) {
    this._idempotent = value;
  }

  get maxAttempts(): number | undefined {
    return this._maxAttempts;
  }

  set maxAttempts(value: number) {
    this._maxAttempts = value;
  }

  get minRouteAttemptMs(): number | undefined {
    return this._minRouteAttemptMs;
  }

  set minRouteAttemptMs(value: number | undefined) {
    this._minRouteAttemptMs = value;
  }

  get firstPayloadTimeoutMs(): number | undefined {
    return this._firstPayloadTimeoutMs;
  }

  set firstPayloadTimeoutMs(value: number | undefined) {
    this._firstPayloadTimeoutMs = value;
  }

  get addressFailover(): boolean | undefined {
    return this._addressFailover;
  }

  set addressFailover(value: boolean) {
    this._addressFailover = value;
  }

  get preRequestAddressFailover(): boolean | undefined {
    return this._preRequestAddressFailover;
  }

  set preRequestAddressFailover(value: boolean) {
    this._preRequestAddressFailover = value;
  }

  get resetTimeoutOnStreamActivity(): boolean | undefined {
    return this._resetTimeoutOnStreamActivity;
  }

  set resetTimeoutOnStreamActivity(value: boolean) {
    this._resetTimeoutOnStreamActivity = value;
  }

  /** Whether the body can be re-sent on a retry; settled by ResilienceValve. （再試行時に本文を再送できるか。ResilienceValve が確定させる。） */
  get bodyReplayable(): boolean | undefined {
    return this._bodyReplayable;
  }

  set bodyReplayable(value: boolean) {
    this._bodyReplayable = value;
  }

  // 【補足】_url が相対パスなどで URL として解析できない場合は、`?` か `#` の手前までをパスとみなす。
  get path(): string {
    if (this._path !== undefined) return this._path;
    try {
      return new URL(this._url).pathname;
    } catch {
      return this._url.split(/[?#]/, 1)[0] ?? '';
    }
  }

  get query(): Readonly<Record<string, string>> | undefined {
    return this._query;
  }

  get requestId(): string | undefined {
    return this._requestId;
  }

  get captureErrorBody(): boolean {
    return this._captureErrorBody;
  }

  get maxResponseBytes(): number {
    return this._maxResponseBytes;
  }

  // ─── In-place mutations ──────────────────────────────────────────────────
  // ─── その場での変更（破壊的操作） ───

  /** Merge headers onto the request, overwriting same-name keys. （ヘッダーをリクエストにマージし、同名キーを上書きする。※大文字小文字が異なる同名ヘッダーは残る点が setHeader と異なる。） */
  mergeHeaders(headers: Readonly<Record<string, string>>): void {
    Object.assign(this._headers, headers);
  }

  /**
   * Run a mutator over the headers in place, so callers can reuse header
   * utilities (case-insensitive writes, canonical request-id) without reaching
   * into the internal record directly.
   *
   * 日本語
   * ヘッダーに対して変更関数（mutator）をその場で実行する。呼び出し側は内部のレコードに直接触れずに、
   * ヘッダー用ユーティリティ（大文字小文字を区別しない書き込み、正規化された request-id など）を再利用できる。
   */
  mutateHeaders(mutator: (headers: Record<string, string>) => void): void {
    mutator(this._headers);
  }

  /** Whether an earlier pipeline stage has already selected authentication. （パイプラインの前段が既に認証方式を決めた（Authorization ヘッダーを設定した）か。） */
  hasAuthorizationHeader(): boolean {
    return Object.keys(this._headers).some(
      (name) => name.toLowerCase() === 'authorization',
    );
  }

  pathWithQuery(): string {
    if (!this._query) return this.path;
    const search = new URLSearchParams(this._query).toString();
    return search.length > 0 ? `${this.path}?${search}` : this.path;
  }

  // 【補足】W3C Trace Context の traceparent ヘッダー（形式: version-traceId(32桁16進)-parentId(16桁)-flags）から
  // traceId を取り出す。形式不正や全ゼロ（無効値）なら undefined。
  resolveTraceId(): string | undefined {
    const traceparent = Object.entries(this._headers).find(
      ([name]) => name.toLowerCase() === 'traceparent',
    )?.[1];
    const match = traceparent?.match(
      /^[\da-f]{2}-([\da-f]{32})-[\da-f]{16}-[\da-f]{2}$/i,
    );
    const traceId = match?.[1];
    return traceId && !/^0{32}$/.test(traceId)
      ? traceId.toLowerCase()
      : undefined;
  }
}
