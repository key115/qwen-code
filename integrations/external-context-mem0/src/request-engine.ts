/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { buildSearchUrl } from './config.js';
import type {
  DialectV1,
  ExternalContextItem,
  SearchRuntimeConfiguration,
  ScopeLocation,
  SearchProvider,
  AuthenticationKind,
} from './types.js';

// 【補足】このファイルの役割: ダイアレクト設定に従って検索 HTTP リクエストを組み立て、応答を
// ExternalContextItem の配列に正規化する「リクエストエンジン」。
// 呼び出し元: main.ts（MCP の context_search 用）と auto-recall.ts（自動検索フック用）の createRequestEngine()。
// applyAuthentication() と readBoundedBody() は書き込み・削除のエンジン（write-request-engine.ts /
// delete-request-engine.ts）でも共有される。
// 方針: リトライなし、リダイレクト追従なし、応答は 1 MiB まで、結果は最大 5 件（README の Runtime guarantees）。

// 【補足】受け取る最大件数と、応答本文の最大サイズ。
const MAX_RESULTS = 5;
const MAX_RESPONSE_BYTES = 1024 * 1024;

// 【補足】fetch と同じシグネチャの関数型。テストで本物のネットワークの代わりにモック関数を渡すための型。
export type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

// 【補足】検索関数（SearchProvider）を作って返す。返された関数は呼ばれるたびに次を行う:
//   1. URL を組み立て、認証ヘッダーを付ける
//   2. ダイアレクトに従い query / scope / 件数 / threshold / rerank を URL か JSON 本文に配置
//      （POST のときだけ本文があり content-type を付ける）
//   3. redirect: 'manual' で送信（資格情報を別ホストへ送らない）。中断は呼び出し側の signal で行う
//   4. 2xx 以外はエラー。本文を上限付きで読み JSON として解析
//   5. normalizeResponse() で結果配列を ExternalContextItem[] に変換
// クロージャー（closure）で runtime と fetcher を保持しており、Java の「設定を持ったオブジェクトの
// search メソッド」と同じ役割を関数 1 つで表している。
export function createRequestEngine(
  runtime: SearchRuntimeConfiguration,
  fetcher: FetchLike = fetch,
): SearchProvider {
  return async ({ query, signal }) => {
    const url = buildSearchUrl(runtime.instance, runtime.dialect);
    const headers = new Headers({ accept: 'application/json' });
    applyAuthentication(headers, runtime);
    const body = buildRequest(url, runtime, query);
    if (body !== undefined) headers.set('content-type', 'application/json');

    const response = await fetcher(url, {
      method: runtime.dialect.search.method,
      headers,
      body,
      redirect: 'manual',
      signal,
    });
    if (!response.ok || (response.status >= 300 && response.status < 400)) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error('Provider request failed.');
    }

    let payload: unknown;
    try {
      payload = JSON.parse(await readBoundedBody(response)) as unknown;
    } catch {
      throw new Error('Provider response is invalid.');
    }
    return normalizeResponse(payload, runtime.dialect);
  };
}

// 【補足】ダイアレクトの auth に従って認証ヘッダーを設定する。
// 引数の型は「dialect.auth と credential さえあればよい」という構造的な型にしてあり、
// 検索・書き込み・削除どの実行時設定でも渡せる（TypeScript は名前ではなく形で型の互換性を判断する）。
export function applyAuthentication(
  headers: Headers,
  runtime: { dialect: { auth: AuthenticationKind }; credential: string },
): void {
  switch (runtime.dialect.auth) {
    case 'authorization-token':
      headers.set('authorization', `Token ${runtime.credential}`);
      break;
    case 'authorization-bearer':
      headers.set('authorization', `Bearer ${runtime.credential}`);
      break;
    case 'x-api-key':
      headers.set('x-api-key', runtime.credential);
      break;
    default:
      throw new Error('Provider authentication is invalid.');
  }
}

// 【補足】リクエストの各値を配置し、POST なら JSON 本文の文字列を、GET なら undefined を返す。
// url は searchParams を直接変更する（副作用あり）。件数は常に MAX_RESULTS（5）を送る。
// 例（POST、userIdLocation='json.filters'、limitField='limit'）:
//   { "query": "...", "filters": { "user_id": "repository-memory" }, "limit": 5 }
// 例（GET、queryLocation='query'、userIdLocation='query'）:
//   /memories/search?query=...&user_id=repository-memory&limit=5
function buildRequest(
  url: URL,
  runtime: SearchRuntimeConfiguration,
  query: string,
): string | undefined {
  const body: Record<string, unknown> = {};
  placeValue(url, body, runtime.dialect.search.queryLocation, 'query', query);
  placeValue(
    url,
    body,
    runtime.dialect.search.userIdLocation,
    'user_id',
    runtime.instance.scope.userId,
  );
  placeValue(
    url,
    body,
    runtime.dialect.search.agentIdLocation,
    'agent_id',
    runtime.instance.scope.agentId,
  );
  placeValue(
    url,
    body,
    runtime.dialect.search.appIdLocation,
    'app_id',
    runtime.instance.scope.appId,
  );
  if (runtime.dialect.search.limitField !== 'omit') {
    placeMethodValue(
      url,
      body,
      runtime.dialect,
      runtime.dialect.search.limitField,
      MAX_RESULTS,
    );
  }
  if (runtime.dialect.search.threshold !== undefined) {
    placeMethodValue(
      url,
      body,
      runtime.dialect,
      'threshold',
      runtime.dialect.search.threshold,
    );
  }
  if (runtime.dialect.search.rerank !== undefined) {
    placeMethodValue(
      url,
      body,
      runtime.dialect,
      'rerank',
      runtime.dialect.search.rerank,
    );
  }
  return runtime.dialect.search.method === 'POST'
    ? JSON.stringify(body)
    : undefined;
}

// 【補足】メソッドに応じて値を置く（GET → クエリ文字列、POST → JSON 本文直下）。件数・threshold・rerank 用。
function placeMethodValue(
  url: URL,
  body: Record<string, unknown>,
  dialect: DialectV1,
  name: string,
  value: string | number | boolean,
): void {
  if (dialect.search.method === 'GET') {
    url.searchParams.set(name, String(value));
  } else {
    body[name] = value;
  }
}

// 【補足】ダイアレクトで指定された場所に値を置く（query / scope 用）。omit なら何もしない。
// omit 以外で値が無いのは設定検証（config.ts の requireScopeValue）で弾かれているはずだが、念のため例外にする。
function placeValue(
  url: URL,
  body: Record<string, unknown>,
  location: ScopeLocation | 'json' | 'query',
  name: string,
  value: string | undefined,
): void {
  if (location === 'omit') return;
  if (value === undefined) throw new Error('Provider request is invalid.');
  if (location === 'query') {
    url.searchParams.set(name, value);
    return;
  }
  if (location === 'json') {
    body[name] = value;
    return;
  }
  const filters = (body['filters'] ??= {}) as Record<string, unknown>;
  filters[name] = value;
}

// 【補足】応答本文を最大 1 MiB まで読む。Content-Length が上限超過なら読まずに破棄、読み込み中に
// 超えた場合もキャンセルして例外。最後に UTF-8 として厳密にデコード（不正なバイト列は例外）。
// response.text() だと全量を読み込んでからでないとサイズが分からないので、ストリームを自前で読む。
export async function readBoundedBody(response: Response): Promise<string> {
  const declaredLength = response.headers.get('content-length');
  if (declaredLength !== null) {
    const bytes = Number(declaredLength);
    if (Number.isFinite(bytes) && bytes > MAX_RESPONSE_BYTES) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error('Provider response is invalid.');
    }
  }
  if (!response.body) throw new Error('Provider response is invalid.');

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined) continue;
      total += value.byteLength;
      if (total > MAX_RESPONSE_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new Error('Provider response is invalid.');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(body);
}

// 【補足】応答から結果配列を取り出し、各要素を変換して不正な要素を捨て、上流の順序のまま最大 5 件に絞る。
function normalizeResponse(
  value: unknown,
  dialect: DialectV1,
): readonly ExternalContextItem[] {
  const collection = readCollection(value, dialect);
  return collection
    .map((item) => parseItem(item, dialect))
    .filter((item): item is ExternalContextItem => item !== undefined)
    .slice(0, MAX_RESULTS);
}

// 【補足】結果配列の場所: 'root-array' なら応答全体が配列、'results' なら { results: [...] }。
function readCollection(value: unknown, dialect: DialectV1): unknown[] {
  if (dialect.response.collection === 'root-array') {
    if (!Array.isArray(value)) throw new Error('Provider response is invalid.');
    return value;
  }
  if (!isRecord(value) || !Array.isArray(value['results'])) {
    throw new Error('Provider response is invalid.');
  }
  return value['results'];
}

// 【補足】結果 1 件を変換する。ダイアレクトの idField / contentField から空でない文字列を取り出し、
// title / uri / updatedAt / score は設定されていて型が合う場合だけコピーする。必須項目が無ければ undefined。
function parseItem(
  value: unknown,
  dialect: DialectV1,
): ExternalContextItem | undefined {
  if (!isRecord(value)) return undefined;
  const id = value[dialect.response.idField];
  const content = value[dialect.response.contentField];
  if (
    typeof id !== 'string' ||
    id.length === 0 ||
    typeof content !== 'string' ||
    content.length === 0
  ) {
    return undefined;
  }

  const item: ExternalContextItem = { id, content };
  copyStringField(value, item, dialect.response.titleField, 'title');
  copyStringField(value, item, dialect.response.uriField, 'uri');
  copyStringField(value, item, dialect.response.updatedAtField, 'updatedAt');
  if (dialect.response.scoreField !== 'omit') {
    const score = value[dialect.response.scoreField];
    if (typeof score === 'number' && Number.isFinite(score)) item.score = score;
  }
  return item;
}

// 【補足】応答のフィールド（sourceField）が空でない文字列なら、結果のフィールド（targetField）にコピーする。
function copyStringField(
  source: Record<string, unknown>,
  target: ExternalContextItem,
  sourceField: 'title' | 'uri' | 'updated_at' | 'updatedAt' | 'omit',
  targetField: 'title' | 'uri' | 'updatedAt',
): void {
  if (sourceField === 'omit') return;
  const value = source[sourceField];
  if (typeof value === 'string' && value.length > 0) {
    target[targetField] = value;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
