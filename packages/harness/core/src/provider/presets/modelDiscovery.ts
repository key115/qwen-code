/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: OpenAI 互換の `GET {baseUrl}/models` を呼んで、接続先で使えるモデル ID の一覧を
// 自動取得する（接続ウィザードのモデル選択ステップ向け）。失敗しても例外にせず null を返し、
// 呼び出し側はプリセットに用意された既定のモデル一覧を使い続ける。
// 安全対策: 5 秒のタイムアウト、1 MiB の応答サイズ上限、不正文字や長すぎる ID の除外。
// 【補足】`5_000` の `_` は数値の桁区切り（Java と同じ）。UNSAFE_MODEL_ID_CHARS はカンマ・制御文字・改行類を表す
// Unicode プロパティ（\p{C} 等）で、settings やログを壊しうる ID を弾く。
const DISCOVERY_TIMEOUT_MS = 5_000;
const DISCOVERY_MAX_BYTES = 1024 * 1024;
const MAX_MODEL_ID_LENGTH = 256;
const UNSAFE_MODEL_ID_CHARS = /[,\p{C}\p{Zl}\p{Zp}]/u;

export interface DiscoverProviderModelsOptions {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly signal?: AbortSignal;
  readonly fetchImpl?: typeof fetch;
}

/**
 * `GET {baseUrl}/models` with the provider key. Returns `null` whenever the
 * endpoint cannot be trusted or reached; the wizard keeps its seeded list.
 *
 * 日本語
 * プロバイダーのキーを付けて `GET {baseUrl}/models` を呼ぶ。エンドポイントが信頼できない、または到達できない
 * 場合は常に `null` を返し、ウィザードは最初から用意していた一覧を使い続ける。
 *
 * 【補足】AbortController でタイムアウトと呼び出し元の中断（options.signal）の両方に対応している。
 * finally でタイマー解除とイベントリスナー解除を必ず行い、リソースリークを防ぐ。
 */
export async function discoverProviderModels(
  options: DiscoverProviderModelsOptions,
): Promise<string[] | null> {
  const baseUrl = options.baseUrl.trim().replace(/\/+$/, '');
  const apiKey = options.apiKey.trim();
  if (!baseUrl || !apiKey) return null;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), DISCOVERY_TIMEOUT_MS);
  const detach = linkAbortSignal(options.signal, controller);
  try {
    const response = await (options.fetchImpl ?? fetch)(
      `${baseUrl}/models`,
      {
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        signal: controller.signal,
      },
    );
    if (!response.ok) return null;
    const body = await response.text();
    if (body.length > DISCOVERY_MAX_BYTES) return null;
    const models = readModels(JSON.parse(body));
    return models
      ? orderModels(models).map((model) => model.id)
      : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
    detach?.();
  }
}

// 【補足】/models 応答から読み取ったモデル 1 件。created は作成日時（Unix 秒）で、並べ替えに使う。
interface DiscoveredModel {
  readonly id: string;
  readonly created?: number;
}

// 【補足】`{ data: [{ id, created? }, ...] }` 形式を検証しながら読む。形式が崩れた要素が 1 つでもあれば
// 応答全体を信頼せず null。ID は空・長すぎ・不正文字・重複のものを黙って除外する。
function readModels(value: unknown): DiscoveredModel[] | null {
  if (!isRecord(value) || !Array.isArray(value['data'])) return null;
  const models: DiscoveredModel[] = [];
  const seen = new Set<string>();
  for (const item of value['data']) {
    if (!isRecord(item)) return null;
    const id = readString(item['id']);
    if (id === undefined) return null;
    const trimmed = id.trim();
    if (
      trimmed &&
      trimmed.length <= MAX_MODEL_ID_LENGTH &&
      !UNSAFE_MODEL_ID_CHARS.test(trimmed) &&
      !seen.has(trimmed)
    ) {
      seen.add(trimmed);
      const created = item['created'];
      const creationTime =
        typeof created === 'number' &&
        Number.isFinite(created) &&
        created >= 0
          ? created
          : undefined;
      models.push({
        id: trimmed,
        ...(creationTime === undefined ? {} : { created: creationTime }),
      });
    }
  }
  return models.length > 0 ? models : null;
}

/** 与上游一致：全部条目都有 created 时按新到旧排序，否则保留服务端顺序。 （上流と同じ挙動: 全件に created があれば新しい順に並べ、そうでなければサーバーの順序を保つ） */
function orderModels(models: DiscoveredModel[]): DiscoveredModel[] {
  if (!models.every((model) => model.created !== undefined)) return models;
  return [...models].sort(
    (left, right) => (right.created ?? 0) - (left.created ?? 0),
  );
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

// 【補足】呼び出し元の AbortSignal が中断されたら内部の controller も中断する（連動させる）。
// すでに中断済みなら即座に中断。戻り値はリスナー解除用の関数（finally で呼ぶ）。
function linkAbortSignal(
  caller: AbortSignal | undefined,
  controller: AbortController,
): (() => void) | undefined {
  if (!caller) return undefined;
  if (caller.aborted) {
    controller.abort(caller.reason);
    return undefined;
  }
  const abort = () => controller.abort(caller.reason);
  caller.addEventListener('abort', abort, { once: true });
  return () => caller.removeEventListener('abort', abort);
}

// 【補足】型ガード（type guard）: 戻り値型 `value is ...` により、true のとき呼び出し側で value が
// Record（プレーンなオブジェクト）として扱える。Java の instanceof 後のキャストを型システムが自動で行うイメージ。
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
