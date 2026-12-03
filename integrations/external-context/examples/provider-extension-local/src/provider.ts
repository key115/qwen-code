/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ContextItem } from './profile.js';

// 【補足】このファイルの役割: プロバイダーの既存 REST API を呼び出して検索結果を取得する部分。
// サンプルをコピーしたプロバイダーチームが、自社 API に合わせて書き換える想定の箇所（README の Customize 手順 3）。
// ここでは Generic HTTP Search V1 と同じ形（POST /v1/context/search、Bearer 認証、{ query, limit }）を例示している。
// 設定は環境変数 PROVIDER_CONTEXT_BASE_URL / PROVIDER_CONTEXT_TOKEN から読み、
// モデルが接続先やテナント等を選べないようにしている（README: モデル選択のエンドポイントやフィルターを追加しない）。

// 【補足】応答本文の最大サイズ（1 MiB）。
const MAX_RESPONSE_BYTES = 1024 * 1024;

// 【補足】設定不備を表す例外。main.ts はこの例外のメッセージだけを stderr に出す。
export class ProviderConfigurationError extends Error {}

// 【補足】起動時に設定を検証するだけの関数（値は捨てる）。不備があれば例外を投げる。
export function validateProviderConfiguration(): void {
  readProviderConfiguration();
}

// 【補足】検索を実行する。手順:
//   1. 環境変数から設定を読む（毎回読むが軽い処理）
//   2. POST {baseUrl}/v1/context/search。redirect: 'manual' でリダイレクトを追従しない
//      （トークンを別ホストへ送らないため）
//   3. 2xx 以外（3xx 含む）は本文を破棄してエラー
//   4. 上限付きで本文を読み JSON として解析、items 配列から妥当な項目だけを最大 5 件返す
// 長さの切り詰めは profile.ts の renderResult() が行う。
export async function searchProvider(input: {
  query: string;
  signal: AbortSignal;
}): Promise<readonly ContextItem[]> {
  const { baseUrl, token } = readProviderConfiguration();
  const response = await fetch(new URL('/v1/context/search', baseUrl), {
    method: 'POST',
    headers: {
      accept: 'application/json',
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ query: input.query, limit: 5 }),
    redirect: 'manual',
    signal: input.signal,
  });

  if (!response.ok || (response.status >= 300 && response.status < 400)) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error('Provider request failed.');
  }

  const parsed = JSON.parse(await readBoundedBody(response)) as unknown;
  if (!isRecord(parsed) || !Array.isArray(parsed['items'])) {
    throw new Error('Provider response is invalid.');
  }
  return parsed['items']
    .map(parseItem)
    .filter((item): item is ContextItem => item !== undefined)
    .slice(0, 5);
}

function readProviderConfiguration(): { baseUrl: URL; token: string } {
  return {
    baseUrl: readBaseUrl(),
    token: readRequiredEnvironment('PROVIDER_CONTEXT_TOKEN'),
  };
}

// 【補足】ベース URL を読み、検証する。資格情報・クエリ・フラグメント・パス付きの URL は拒否し、
// HTTPS かループバック（localhost 等）への HTTP だけを許可する（トークンを平文で外部に流さないため）。
// どの不備でも同じメッセージにして、設定値を出力に含めない。
function readBaseUrl(): URL {
  const value = readRequiredEnvironment('PROVIDER_CONTEXT_BASE_URL');
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ProviderConfigurationError('Provider configuration is invalid.');
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new ProviderConfigurationError('Provider configuration is invalid.');
  }
  if (url.pathname !== '/' && url.pathname !== '') {
    throw new ProviderConfigurationError('Provider configuration is invalid.');
  }
  const loopback = new Set(['localhost', '127.0.0.1', '[::1]']);
  if (
    url.protocol !== 'https:' &&
    !(url.protocol === 'http:' && loopback.has(url.hostname))
  ) {
    throw new ProviderConfigurationError('Provider configuration is invalid.');
  }
  return url;
}

// 【補足】必須の環境変数を読む。未設定・空に加え、`${NAME}` という文字列のままの値も拒否する。
// qwen-extension.json の env は "${PROVIDER_CONTEXT_TOKEN}" のように書かれており、元の環境変数が無いと
// 展開されずにプレースホルダーがそのまま渡ってくる可能性があるため。
function readRequiredEnvironment(name: string): string {
  const value = process.env[name];
  if (!value || value === '${' + name + '}') {
    throw new ProviderConfigurationError(
      'Provider configuration is unavailable.',
    );
  }
  return value;
}

// 【補足】応答本文を最大 1 MiB まで読む。Content-Length が上限を超えていれば読まずに打ち切り、
// 実際の読み込み中に超えた場合もストリームをキャンセルして打ち切る。最後に UTF-8 として厳密にデコードする
// （fatal: true で不正なバイト列は例外）。本体の ../../src/http-client.ts の readBoundedBody() を簡略化したもの。
async function readBoundedBody(response: Response): Promise<string> {
  const declaredLength = response.headers.get('content-length');
  if (
    declaredLength !== null &&
    Number.parseInt(declaredLength, 10) > MAX_RESPONSE_BYTES
  ) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error('Provider response is invalid.');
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

// 【補足】応答の 1 項目を ContextItem に変換する。id と content は空でない文字列が必須で、
// title / uri / score / updated_at（または updatedAt）は型が合うときだけ取り込む。不正なら undefined。
function parseItem(value: unknown): ContextItem | undefined {
  if (!isRecord(value)) return undefined;
  const id = value['id'];
  const content = value['content'];
  if (
    typeof id !== 'string' ||
    id.length === 0 ||
    typeof content !== 'string' ||
    content.length === 0
  ) {
    return undefined;
  }

  const item: ContextItem = { id, content };
  if (typeof value['title'] === 'string') item.title = value['title'];
  if (typeof value['uri'] === 'string') item.uri = value['uri'];
  if (typeof value['score'] === 'number' && Number.isFinite(value['score'])) {
    item.score = value['score'];
  }
  const updatedAt = value['updated_at'] ?? value['updatedAt'];
  if (typeof updatedAt === 'string') item.updatedAt = updatedAt;
  return item;
}

// 【補足】型ガード。プレーンなオブジェクト（null・配列以外）なら true。
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
