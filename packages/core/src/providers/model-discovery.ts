/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { fetchWithPolicy } from '../utils/fetch.js';
import type { ModelSpec } from './types.js';

// 【補足】このファイルの役割: プロバイダーの `/models` エンドポイント（OpenAI 互換 / Anthropic 互換）に問い合わせ、
// 実際に利用可能なモデル一覧を動的に取得（discovery）する。取得できなければ null を返し、
// 呼び出し側はプリセットの静的モデル一覧（staticModels）にフォールバックする。
// 主な呼び出し元: packages/cli/src/ui/auth/ProviderSetupSteps.tsx（プロバイダー設定ウィザード）、
// packages/cli/src/ui/hooks/useProviderUpdates.ts（既存設定のモデル一覧更新）。

// 【補足】発見処理のタイムアウト（5 秒）、レスポンス本文の上限（1MiB）、モデル ID の最大長。
// 外部サーバーの応答を UI に表示するため、遅延・巨大応答・異常な ID から保護する目的。
const DISCOVERY_TIMEOUT_MS = 5000;
const DISCOVERY_MAX_BYTES = 1024 * 1024;
const MAX_MODEL_ID_LENGTH = 256;
// The wizard joins ids with commas and renders them raw, so a served id with
// a comma or a code point in the Unicode C (other) category would split into
// bogus models or poison the TUI.
//
// 日本語
// ウィザードはモデル ID をカンマで結合し、加工せず表示します。
// 提供された ID にカンマや Unicode の C（その他）カテゴリのコードポイントが含まれると、
// 架空のモデルに分割されたり、TUI の表示が乱れたりします。
// 【補足】\p{C} は制御文字等、\p{Zl}/\p{Zp} は行区切り・段落区切り。`u` フラグで Unicode プロパティを有効にしている。
const UNSAFE_MODEL_ID_CHARS = /[,\p{C}\p{Zl}\p{Zp}]/u;

// 【補足】discoverProviderModels の引数。protocol で問い合わせ URL と認証ヘッダーの形式が変わる。
// maxRedirects はリダイレクト追従回数の上限（API キーを想定外のホストへ送らないための制限）。
interface DiscoverProviderModelsOptions {
  baseUrl: string;
  apiKey: string;
  staticModels: readonly ModelSpec[];
  signal?: AbortSignal;
  protocol?: 'openai' | 'openai-responses' | 'anthropic';
  maxRedirects?: number;
}

interface DiscoveredModel {
  id: string;
  created?: number;
}

// 【補足】`/models` のレスポンス JSON を検証しながら DiscoveredModel[] に変換する。
// 対応する形式:
//   - OpenAI / Anthropic 形式: `{ data: [{ id, created? }, ...] }`
//   - `{ models: { "<id>": {...}, ... } }` のようにモデル ID をキーとするオブジェクト形式
// 要素に id が無い・文字列でないなど形式が崩れていれば全体を null（信頼できない応答）とする。
// 一方、空・長すぎる・危険な文字を含む・重複する ID は個別にスキップする。
// created（作成日時の UNIX 秒）は有限の非負数の時だけ保持する。有効なモデルが 0 件なら null。
// `value: unknown` を受けて typeof / in で絞り込むのは、外部入力を安全に扱う TypeScript の型ガード（narrowing）の典型。
function readModels(value: unknown): DiscoveredModel[] | null {
  if (!value || typeof value !== 'object') {
    return null;
  }
  const listing = value as { data?: unknown; models?: unknown };
  const data =
    listing.data ??
    (listing.models &&
    typeof listing.models === 'object' &&
    !Array.isArray(listing.models)
      ? Object.entries(listing.models)
          .filter(
            ([, model]) =>
              model !== null &&
              typeof model === 'object' &&
              !Array.isArray(model),
          )
          .map(([id]) => ({ id }))
      : undefined);
  if (!Array.isArray(data)) {
    return null;
  }

  const models: DiscoveredModel[] = [];
  const seen = new Set<string>();
  for (const item of data) {
    if (!item || typeof item !== 'object' || !('id' in item)) {
      return null;
    }
    const id = (item as { id?: unknown }).id;
    if (typeof id !== 'string') {
      return null;
    }
    const trimmedId = id.trim();
    if (
      trimmedId &&
      trimmedId.length <= MAX_MODEL_ID_LENGTH &&
      !UNSAFE_MODEL_ID_CHARS.test(trimmedId) &&
      !seen.has(trimmedId)
    ) {
      seen.add(trimmedId);
      const created = (item as { created?: unknown }).created;
      const creationTime =
        typeof created === 'number' && Number.isFinite(created) && created >= 0
          ? created
          : undefined;
      models.push({
        id: trimmedId,
        ...(creationTime === undefined ? {} : { created: creationTime }),
      });
    }
  }
  return models.length > 0 ? models : null;
}

// 【補足】発見したモデル ID とプリセットの静的モデル定義（staticModels）をマージする。
// 静的定義に同じ ID があればその定義（表示名やコンテキスト長などを含む）を採用し、無ければ `{ id }` だけの最小定義にする。
// 全モデルに created がある場合のみ新しい順にソートする（一部欠けていると順序が不正確になるため、サーバーの順を維持）。
function mergeModelSpecs(
  discoveredModels: DiscoveredModel[],
  staticModels: readonly ModelSpec[],
): ModelSpec[] {
  const staticModelsById = new Map(
    staticModels.map((model) => [model.id, model]),
  );
  const orderedModels = [...discoveredModels];
  if (orderedModels.every((model) => model.created !== undefined)) {
    orderedModels.sort(
      (left, right) => (right.created ?? 0) - (left.created ?? 0),
    );
  }
  return orderedModels.map(({ id }) => staticModelsById.get(id) ?? { id });
}

// 【補足】モデル発見のエントリポイント。手順:
//   1. baseUrl / apiKey が空なら即 null。
//   2. 末尾スラッシュを除去。openai 以外のプロトコルでは末尾の `/v1` を一旦外してから付け直し、必ず `.../v1` に揃える。
//      anthropic では `?limit=1000` を付けて 1 回で多くのモデルを取得する。
//   3. 認証ヘッダー: 本家 Anthropic（*.anthropic.com）だけ `x-api-key`、それ以外（互換プロキシ含む）は `Authorization: Bearer`。
//   4. fetchWithPolicy（タイムアウト・サイズ上限・リダイレクト制限付きの fetch ラッパー）で GET し、2xx 以外は null。
//   5. 応答を readModels で検証し、mergeModelSpecs で静的定義とマージして返す。
// 例外（ネットワークエラー、JSON パース失敗、AbortSignal による中断など）はすべて握りつぶして null を返す。
// 発見は「あれば便利」な付加機能なので、失敗しても静的一覧で続行できるようにするための設計。
// 引数の分割代入 `{ protocol = 'openai', ... }` はデフォルト値付きで、Java の名前付き引数＋デフォルト値に相当する。
export async function discoverProviderModels({
  baseUrl,
  apiKey,
  staticModels,
  signal,
  protocol = 'openai',
  maxRedirects = 2,
}: DiscoverProviderModelsOptions): Promise<ModelSpec[] | null> {
  const normalizedBaseUrl = baseUrl.trim();
  const normalizedApiKey = apiKey.trim();
  if (!normalizedBaseUrl || !normalizedApiKey) {
    return null;
  }

  try {
    let base = normalizedBaseUrl.replace(/\/+$/, '');
    if (protocol !== 'openai') base = base.replace(/\/v1$/, '') + '/v1';
    const modelsUrl = `${base}/models${protocol === 'anthropic' ? '?limit=1000' : ''}`;
    const hostname = new URL(base).hostname.toLowerCase();
    const useAnthropicApiKey =
      protocol === 'anthropic' &&
      (hostname === 'api.anthropic.com' || hostname.endsWith('.anthropic.com'));
    const result = await fetchWithPolicy(modelsUrl, {
      timeoutMs: DISCOVERY_TIMEOUT_MS,
      maxBytes: DISCOVERY_MAX_BYTES,
      maxRedirects,
      headers: {
        Accept: 'application/json',
        ...(protocol === 'anthropic'
          ? { 'anthropic-version': '2023-06-01' }
          : {}),
        ...(useAnthropicApiKey
          ? { 'x-api-key': normalizedApiKey }
          : { Authorization: `Bearer ${normalizedApiKey}` }),
      },
      signal,
    });
    if (
      result.kind !== 'response' ||
      result.status < 200 ||
      result.status >= 300
    ) {
      return null;
    }

    const models = readModels(JSON.parse(result.body.toString('utf8')));
    return models ? mergeModelSpecs(models, staticModels) : null;
  } catch {
    return null;
  }
}
