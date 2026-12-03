/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { ConfigurationError } from './config.js';
import {
  postJson,
  ProviderHttpStatusError,
  validateProviderBaseUrl,
} from './http-client.js';
import {
  getMem0Preset,
  isValidMem0Scope,
  type Mem0Preset,
  type Mem0ScopePlacement,
} from './mem0-presets.js';
import type {
  ExternalContextItem,
  ExternalContextProvider,
  ExternalMemoryWriter,
  GenericHttpProviderConfig,
  Mem0CompatibleProviderConfig,
  Mem0ProviderConfig,
  ProviderConfig,
  RememberResult,
} from './types.js';

// 【補足】このファイルの役割: 各外部サービスとの具体的な通信を担う「アダプター（adapter）」群と、
// 設定から適切なアダプターを生成するファクトリー関数。
// - GenericHttpSearchV1Adapter: 汎用 HTTP 検索契約（POST /v1/context/search）
// - Mem0CompatibleAdapter: Mem0 互換 API（プリセットで方言を吸収。検索と書き込み）
// - Mem0PlatformV3Adapter: 旧形式設定（type 'mem0-platform-v3'）を Mem0CompatibleAdapter に委譲するラッパー
// 呼び出し元: mcp.ts の runMcp()（createProvider / createMemoryWriter）、auto-recall.ts の runAutoRecall()。
// 外部応答は信頼せず、必要なフィールドだけを型チェックしながら取り出す（parse* 関数群）。

// 【補足】定数:
// - MEM0_BASE_URL: クラウド版 Mem0 の固定 URL
// - MAX_PROVIDER_ITEMS: プロバイダーから受け取る最大件数（context.ts の上限と同じ 5 件）
// - UUID_PATTERN: Mem0 Platform の event_id（UUID 形式）の検証用
// - DEFINITIVE_WRITE_REJECTION_STATUSES: 「書き込みが確実に行われていない」と判断できる HTTP ステータス。
//   これ以外（429、5xx、タイムアウトなど）はサーバー側で保存された可能性があるので unknown 扱いにする
const MEM0_BASE_URL = new URL('https://api.mem0.ai/');
const MAX_PROVIDER_ITEMS = 5;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEFINITIVE_WRITE_REJECTION_STATUSES = new Set([400, 401, 403, 404]);

// 【補足】設定の type に応じて検索用アダプターを生成するファクトリー。
export function createProvider(
  config: ProviderConfig,
): ExternalContextProvider {
  switch (config.type) {
    case 'mem0-platform-v3':
      return new Mem0PlatformV3Adapter(config);
    case 'mem0':
      return new Mem0CompatibleAdapter(config);
    case 'generic-http-search-v1':
      return new GenericHttpSearchV1Adapter(config);
    // no default
    // （default 節なし。全 type を網羅していることを型チェックで保証する）
  }
}

// 【補足】書き込み用アダプターを生成する。書き込み非対応（generic-http や write 未定義のプリセット）なら undefined。
// mcp.ts は undefined のとき context_remember ツールを登録しない。
export function createMemoryWriter(
  config: ProviderConfig,
): ExternalMemoryWriter | undefined {
  switch (config.type) {
    case 'mem0-platform-v3':
      return new Mem0PlatformV3Adapter(config);
    case 'mem0':
      return getMem0Preset(config.preset).write === undefined
        ? undefined
        : new Mem0CompatibleAdapter(config);
    case 'generic-http-search-v1':
      return undefined;
    // no default
    // （default 節なし。全 type を網羅していることを型チェックで保証する）
  }
}

// 【補足】Generic HTTP Search V1 契約のアダプター。
// リクエスト: POST {baseUrl}/v1/context/search、Authorization: Bearer <token>、本文 { query, limit }
// 応答: { items: [{ id, content, title?, uri?, score?, updated_at? }] }
// コンストラクターで URL を検証するので、不正な baseUrl は起動時に ConfigurationError になる。
// `constructor(private readonly config: ...)` は引数プロパティで、private な config フィールドを自動定義する。
export class GenericHttpSearchV1Adapter implements ExternalContextProvider {
  private readonly searchUrl: URL;

  constructor(private readonly config: GenericHttpProviderConfig) {
    const baseUrl = validateConfiguredBaseUrl(config.baseUrl);
    this.searchUrl = new URL('/v1/context/search', baseUrl);
  }

  async search(input: {
    query: string;
    limit: number;
    signal: AbortSignal;
  }): Promise<readonly ExternalContextItem[]> {
    const response = await postJson({
      url: this.searchUrl,
      credentialHeader: {
        name: 'authorization',
        value: `Bearer ${this.config.token}`,
      },
      body: { query: input.query, limit: input.limit },
      signal: input.signal,
    });
    return parseGenericItems(response);
  }
}

// 【補足】旧形式の Mem0 Platform 設定（type 'mem0-platform-v3'）用アダプター。
// 中身は Mem0CompatibleAdapter に preset 'mem0-platform-v3' の設定を組み立てて委譲するだけ（委譲パターン）。
// baseUrl 引数はテストでモックサーバーを指すために差し替え可能にしている【推測】。
export class Mem0PlatformV3Adapter
  implements ExternalContextProvider, ExternalMemoryWriter
{
  private readonly delegate: Mem0CompatibleAdapter;

  constructor(config: Mem0ProviderConfig, baseUrl: URL = MEM0_BASE_URL) {
    const origin = validateConfiguredBaseUrl(baseUrl.toString());
    this.delegate = new Mem0CompatibleAdapter({
      type: 'mem0',
      preset: 'mem0-platform-v3',
      endpoint: { origin: origin.toString(), basePath: '' },
      credentialEnv: config.apiKeyEnv,
      credential: config.apiKey,
      scope: { appId: config.appId },
    });
  }

  async search(input: {
    query: string;
    limit: number;
    signal: AbortSignal;
  }): Promise<readonly ExternalContextItem[]> {
    return this.delegate.search(input);
  }

  async remember(input: {
    content: string;
    signal: AbortSignal;
  }): Promise<RememberResult> {
    return this.delegate.remember(input);
  }
}

// 【補足】書き込み要求で例外が出たときの分類。400/401/403/404 なら「確実に失敗（failed）」、
// それ以外（通信断・タイムアウト・5xx 等）は「サーバーで保存されたかもしれない（unknown）」。
function classifyWriteRejection(error: unknown): RememberResult {
  if (
    error instanceof ProviderHttpStatusError &&
    DEFINITIVE_WRITE_REJECTION_STATUSES.has(error.status)
  ) {
    return { status: 'failed' };
  }
  return { status: 'unknown' };
}

// 【補足】非同期書き込み API（'async-status' 形式、Mem0 Platform）の応答を解釈する。
// - status FAILED → failed
// - status PENDING → 受付済み。正しい UUID の event_id があれば accepted、無ければ unknown
// - status SUCCEEDED → stored。ただし event_id があるのに UUID として不正なら、応答を信用できないので unknown
// - それ以外の形 → unknown
function parseMem0RememberResult(response: unknown): RememberResult {
  if (!isRecord(response)) {
    return { status: 'unknown' };
  }

  const status = response['status'];
  const operationId = parsePlatformEventId(response['event_id']);
  if (status === 'FAILED') {
    return { status: 'failed' };
  }
  if (status === 'PENDING') {
    return operationId === undefined
      ? { status: 'unknown' }
      : { status: 'accepted', providerOperationId: operationId };
  }
  if (status === 'SUCCEEDED') {
    if (response['event_id'] !== undefined && operationId === undefined) {
      return { status: 'unknown' };
    }
    return operationId === undefined
      ? { status: 'stored' }
      : { status: 'stored', providerOperationId: operationId };
  }
  return { status: 'unknown' };
}

function parsePlatformEventId(value: unknown): string | undefined {
  return typeof value === 'string' && UUID_PATTERN.test(value)
    ? value
    : undefined;
}

// 【補足】プロバイダーが返した ID を検証する。空白のみ・256 コードポイント超・制御文字を含むものは拒否。
// ID はモデルへの結果に含まれるため、表示を乱す制御文字などを混入させない。
function parseProviderId(value: unknown): string | undefined {
  if (
    typeof value !== 'string' ||
    value.trim().length === 0 ||
    Array.from(value).length > 256 ||
    Array.from(value).some((character) => {
      const code = character.codePointAt(0) ?? 0;
      return code <= 0x1f || code === 0x7f;
    })
  ) {
    return undefined;
  }
  return value;
}

// 【補足】Mem0 互換 API のアダプター。プリセット（mem0-presets.ts）に従って、
// 認証ヘッダー・パス・本文のフィールド名・scope の置き場所・応答の読み方を切り替える。
// コンストラクターで scope・origin・basePath を検証し、不正なら ConfigurationError を投げる。
export class Mem0CompatibleAdapter
  implements ExternalContextProvider, ExternalMemoryWriter
{
  private readonly origin: URL;
  private readonly preset: Mem0Preset;

  constructor(private readonly config: Mem0CompatibleProviderConfig) {
    if (!isValidMem0Scope(config)) {
      throw new ConfigurationError('External context Mem0 scope is invalid.');
    }
    this.preset = getMem0Preset(config.preset);
    this.origin = validateConfiguredBaseUrl(config.endpoint.origin, {
      allowInsecureHttp: config.endpoint.allowInsecureHttp,
      allowInsecureHttpHint: true,
    });
    validateMem0BasePath(config.endpoint.basePath);
  }

  // 【補足】検索リクエストを組み立てて送る。本文の例（mem0-oss プリセット、user_id 設定時）:
  //   { query: "...", top_k: 5, filters: { user_id: "repo-a" } }
  // `[this.preset.search.limitField]: ...` は計算プロパティ名（computed property name）で、
  // キー名を変数の値（'top_k' か 'limit'）で決める書き方。
  async search(input: {
    query: string;
    limit: number;
    signal: AbortSignal;
  }): Promise<readonly ExternalContextItem[]> {
    const body: Record<string, unknown> = {
      query: input.query,
      [this.preset.search.limitField]: Math.min(
        input.limit,
        MAX_PROVIDER_ITEMS,
      ),
      ...this.preset.search.fixedBody,
    };
    applyMem0Scope(body, this.config, this.preset, 'search');
    const response = await postJson({
      url: this.buildUrl(this.preset.search.path),
      credentialHeader: mem0CredentialHeader(
        this.preset,
        this.config.credential,
      ),
      body,
      signal: input.signal,
    });
    return parseMem0Items(response, this.preset.search);
  }

  // 【補足】記憶を書き込む。本文は { messages: [{ role: 'user', content }], infer: false, ...scope }。
  // infer: false は Mem0 側の LLM による要約・抽出（推論）をさせず、内容をそのまま保存する指定
  // （ユーザーが確認画面で承認した文言と保存内容を一致させるため）。
  // 通信失敗は classifyWriteRejection() で failed / unknown に分類し、例外は外に出さない。
  async remember(input: {
    content: string;
    signal: AbortSignal;
  }): Promise<RememberResult> {
    const write = this.preset.write;
    if (write === undefined) {
      return { status: 'unknown' };
    }
    const body: Record<string, unknown> = {
      messages: [{ role: 'user', content: input.content }],
      infer: false,
    };
    applyMem0Scope(body, this.config, this.preset, 'write');
    let response: unknown;
    try {
      response = await postJson({
        url: this.buildUrl(write.path),
        credentialHeader: mem0CredentialHeader(
          this.preset,
          this.config.credential,
        ),
        body,
        signal: input.signal,
      });
    } catch (error) {
      return classifyWriteRejection(error);
    }
    return write.response === 'async-status'
      ? parseMem0RememberResult(response)
      : parseDirectWriteResult(response, write.idField);
  }

  // 【補足】origin + basePath（末尾の / を除去）+ API パスで URL を作る。
  // 例: origin "https://mem0.example.com"、basePath "/api/"、path "/search" → https://mem0.example.com/api/search
  private buildUrl(path: string): URL {
    const url = new URL(this.origin);
    const basePath = this.config.endpoint.basePath.replace(/\/$/u, '');
    url.pathname = `${basePath}${path}`;
    return url;
  }
}

// 【補足】同期書き込み API（'results-id' 形式）の応答 { results: [{ id }, ...] } から、
// 最初の妥当な ID を探して stored を返す。見つからなければ unknown。
function parseDirectWriteResult(
  response: unknown,
  idField: 'id' | 'memory_id',
): RememberResult {
  if (!isRecord(response) || !Array.isArray(response['results'])) {
    return { status: 'unknown' };
  }
  for (const item of response['results']) {
    if (!isRecord(item)) {
      continue;
    }
    const id = parseProviderId(item[idField]);
    if (id !== undefined) {
      return { status: 'stored', providerOperationId: id };
    }
  }
  return { status: 'unknown' };
}

// 【補足】プリセットの認証方式に応じて、資格情報を載せる HTTP ヘッダーを作る。
function mem0CredentialHeader(
  preset: Mem0Preset,
  credential: string,
): { name: 'authorization' | 'x-api-key'; value: string } {
  switch (preset.authentication) {
    case 'authorization-token':
      return { name: 'authorization', value: `Token ${credential}` };
    case 'authorization-bearer':
      return { name: 'authorization', value: `Bearer ${credential}` };
    case 'x-api-key':
      return { name: 'x-api-key', value: credential };
    // no default
    // （default 節なし。全 type を網羅していることを型チェックで保証する）
  }
}

// 【補足】設定の scope（camelCase の userId 等）を、API のフィールド名（snake_case の user_id 等）に
// 変換しながら、プリセットが指定する場所（body / filters / omit）に配置する。body を直接書き換える。
function applyMem0Scope(
  body: Record<string, unknown>,
  config: Mem0CompatibleProviderConfig,
  preset: Mem0Preset,
  operation: 'search' | 'write',
): void {
  const fields = [
    ['userId', 'user_id'],
    ['agentId', 'agent_id'],
    ['appId', 'app_id'],
  ] as const;
  for (const [configField, requestField] of fields) {
    const value = config.scope[configField];
    const placement = preset.scope[configField][operation];
    placeMem0Scope(body, placement, requestField, value);
  }
}

function placeMem0Scope(
  body: Record<string, unknown>,
  placement: Mem0ScopePlacement,
  field: 'user_id' | 'agent_id' | 'app_id',
  value: string | undefined,
): void {
  if (placement === 'omit' || value === undefined) {
    return;
  }
  if (placement === 'body') {
    body[field] = value;
    return;
  }
  // 【補足】filters が未作成なら空オブジェクトを作って body に入れ、その参照を受け取る（`??=` の戻り値は代入後の値）。
  const filters = (body['filters'] ??= {}) as Record<string, unknown>;
  filters[field] = value;
}

// 【補足】basePath を検証する。空文字は OK。それ以外は "/" 始まりで、"//"・クエリ・フラグメント・
// バックスラッシュ・パーセントエンコード・空白・制御文字・"." や ".." のセグメントを含まないこと。
// URL 正規化でパスが別の場所を指してしまう（パストラバーサル等）のを防ぐための厳しめのチェック。
function validateMem0BasePath(value: string): void {
  if (value === '') {
    return;
  }
  if (
    !value.startsWith('/') ||
    value.includes('//') ||
    value.includes('?') ||
    value.includes('#') ||
    value.includes('\\') ||
    value.includes('%') ||
    /\s/u.test(value) ||
    Array.from(value).some((character) => {
      const code = character.codePointAt(0) ?? 0;
      return code <= 0x1f || code === 0x7f;
    }) ||
    value.split('/').some((segment) => segment === '.' || segment === '..')
  ) {
    throw new ConfigurationError('External context Mem0 base path is invalid.');
  }
}

// 【補足】Generic HTTP 応答の items 配列を解析する。items 自体が無ければ不正応答として例外。
// 個々の不正な要素は捨て（undefined を filter で除外）、最大 5 件に絞る。
// `(item): item is ExternalContextItem => ...` は filter に型ガードを渡し、結果の配列型から undefined を外す書き方。
function parseGenericItems(response: unknown): readonly ExternalContextItem[] {
  if (!isRecord(response) || !Array.isArray(response['items'])) {
    throw new Error('External context provider returned an invalid response.');
  }
  return response['items']
    .map(parseGenericItem)
    .filter((item): item is ExternalContextItem => item !== undefined)
    .slice(0, MAX_PROVIDER_ITEMS);
}

function parseGenericItem(value: unknown): ExternalContextItem | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  return parseItemFields(value, 'id', ['content']);
}

// 【補足】Mem0 系の検索応答 { results: [...] } を解析する。プリセットの idField / contentFields で
// ID と本文を取り出す。directImportMessages が有効で、その記憶が infer:false で登録されたものなら、
// 本文に入っているメッセージ配列 JSON から元のテキストを取り出す。
function parseMem0Items(
  response: unknown,
  search: Mem0Preset['search'],
): readonly ExternalContextItem[] {
  const values =
    isRecord(response) && Array.isArray(response['results'])
      ? response['results']
      : undefined;
  if (!values) {
    throw new Error('External context provider returned an invalid response.');
  }
  return values
    .map((value) => {
      if (!isRecord(value)) return undefined;
      const item = parseItemFields(value, search.idField, search.contentFields);
      if (item && search.directImportMessages && value['infer'] === false) {
        item.content = parseDirectImportContent(item.content);
      }
      return item;
    })
    .filter((item): item is ExternalContextItem => item !== undefined)
    .slice(0, MAX_PROVIDER_ITEMS);
}

// 【補足】直接登録（infer:false）された記憶の本文が '[{"role":"user","content":"..."}]' のような
// JSON 文字列だった場合、その content だけを取り出す。形が合わなければ元の文字列をそのまま返す。
function parseDirectImportContent(content: string): string {
  try {
    const messages: unknown = JSON.parse(content);
    if (
      Array.isArray(messages) &&
      messages.length === 1 &&
      isRecord(messages[0]) &&
      messages[0]['role'] === 'user' &&
      typeof messages[0]['content'] === 'string' &&
      messages[0]['content'].length > 0
    ) {
      return messages[0]['content'];
    }
  } catch {
    // Older PolarDB direct imports can return plain text.
    // 古い PolarDB の直接インポートはプレーンテキストを返すことがある（JSON でなくても正常）。
  }
  return content;
}

// 【補足】応答 1 件から ExternalContextItem を作る共通処理。
// - id は idKey のフィールド、本文は contentKeys を順に見て最初に空でない文字列
// - 任意フィールド（title / uri / updated_at または updatedAt / score）は型が合うときだけ設定
// 必須の id・本文が無ければ undefined（その結果は捨てられる）。
// 長さの制限はここではかけず、context.ts の renderExternalContext() が担当する。
function parseItemFields(
  value: Record<string, unknown>,
  idKey: 'id' | 'memory_id',
  contentKeys: ReadonlyArray<'content' | 'memory' | 'text'>,
): ExternalContextItem | undefined {
  const id = value[idKey];
  const content = contentKeys
    .map((key) => value[key])
    .find(
      (candidate): candidate is string =>
        typeof candidate === 'string' && candidate.length > 0,
    );
  if (typeof id !== 'string' || id.length === 0 || content === undefined) {
    return undefined;
  }

  const optional = {
    title: parseOptionalString(value['title']),
    uri: parseOptionalString(value['uri']),
    updatedAt: parseOptionalString(value['updated_at'] ?? value['updatedAt']),
    score:
      typeof value['score'] === 'number' && Number.isFinite(value['score'])
        ? value['score']
        : undefined,
  };

  const item: ExternalContextItem = { id, content };
  if (optional.title !== undefined) {
    item.title = optional.title;
  }
  if (optional.uri !== undefined) {
    item.uri = optional.uri;
  }
  if (optional.updatedAt !== undefined) {
    item.updatedAt = optional.updatedAt;
  }
  if (optional.score !== undefined) {
    item.score = optional.score;
  }
  return item;
}

function parseOptionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// 【補足】http-client.ts の validateProviderBaseUrl() の例外を ConfigurationError に変換するラッパー。
// 設定ミスとしてメッセージを利用者に表示できるようにするため。
function validateConfiguredBaseUrl(
  value: string,
  options?: { allowInsecureHttp?: boolean; allowInsecureHttpHint?: boolean },
): URL {
  try {
    return validateProviderBaseUrl(value, options);
  } catch (error) {
    throw new ConfigurationError(
      error instanceof Error
        ? error.message
        : 'External context provider URL is invalid.',
    );
  }
}
