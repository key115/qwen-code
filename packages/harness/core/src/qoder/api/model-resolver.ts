/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Qoder のモデルカタログ（ゲートウェイから取得）を、ホスト共通の Model 型へ変換し、
// ModelResolver（モデル一覧の問い合わせ口）として提供する。
// 呼び出し元: packages/harness/core/src/provider/qoder/qoderProvider.ts の QoderProvider コンストラクター
// （createQoderModelResolver(options.client, models)）。/model コマンドやセッション開始時の可否判定がこの結果を使う。
// キャッシュ方針: 60 秒の TTL ＋ stale-while-revalidate（古いキャッシュを即返しつつ裏で更新）。

import type {
  Model,
  ModelConfig,
  ReasoningEffortLevel,
} from '../../provider/model/model.js';
import type {
  ModelListOptions,
  ModelResolver,
} from '../../provider/model/modelResolver.js';
import { QODER_PROVIDER_ID } from '../../provider/modelProvider.js';
import { runLogger } from '../../utils/runLogger.js';
import type { QoderClient } from './client/qoderClient.js';
import type {
  QoderModelCatalogEntry,
  QoderModelReasoningConfig,
} from './model-catalog.js';

const CATALOG_TTL_MS = 60_000;

// 【補足】ホストが理解できる effort レベルの一覧。サーバーがこれ以外の値を返しても無視する（isReasoningEffortLevel で判定）。
const REASONING_EFFORTS: readonly ReasoningEffortLevel[] = [
  'none',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
];

/** Map one gateway catalog entry onto the host `Model` DTO. （ゲートウェイのカタログ 1 件をホストの `Model` DTO に変換する。） */
// 【補足】maxContextTokens は、段階（contextWindows）があればその最大値、無ければ maxInputTokens → defaultContextWindow → 0 の順で決める。
// ツール呼び出し（tools）は全モデル対応として true 固定。
export function toQoderModel(entry: QoderModelCatalogEntry): Model {
  const contextWindows = entry.contextWindows.map((tokens) => ({ tokens }));
  const maxContextTokens =
    entry.contextWindows.length > 0
      ? Math.max(...entry.contextWindows)
      : (entry.maxInputTokens ?? entry.defaultContextWindow ?? 0);
  const defaultModelConfig = buildDefaultModelConfig(entry);

  return {
    source: QODER_PROVIDER_ID,
    key: entry.key,
    displayName: entry.displayName,
    enabled: entry.enabled,
    isDefault: entry.isDefault,
    capabilities: {
      tools: true,
      vision: entry.isVision,
      reasoning: {
        supported: entry.isReasoning,
        supportedEfforts: mapEfforts(entry),
      },
      contextWindows,
    },
    limits: {
      maxContextTokens,
      ...(entry.maxOutputTokens !== undefined
        ? { maxOutputTokens: entry.maxOutputTokens }
        : {}),
    },
    ...(defaultModelConfig ? { defaultModelConfig } : {}),
  };
}

/**
 * Qoder catalog resolver backed by the shared client.
 *
 * The catalog is written back into `models` so the existing
 * `CustomModelSelector` keeps working with its synchronous lookups; the
 * resolver owns fetching, TTL caching, and the bootstrap fallback.
 *
 * 日本語
 * 共有クライアントを使った Qoder カタログのリゾルバー。
 *
 * 取得したカタログは引数の `models` 配列に書き戻すので、既存の `CustomModelSelector` は同期的な検索のまま動き続けられる。
 * 取得・TTL キャッシュ・起動直後のフォールバックはこのリゾルバーが受け持つ。
 * 【補足】`models` は呼び出し元と共有する可変配列で、中身を splice で丸ごと入れ替える（writeModels）。
 * 配列オブジェクト自体を差し替えないのは、他のコンポーネントが同じ配列への参照を保持しているため。
 * loadedAt / loading はクロージャー変数（この関数呼び出しごとの private な状態。Java の匿名クラスのフィールドに近い）。
 */
export function createQoderModelResolver(
  client: QoderClient,
  models: Model[],
): ModelResolver {
  let loadedAt = 0;
  let loading: Promise<Model[]> | undefined;

  // 【補足】一覧を返す入口。分岐:
  // 1. force でなく TTL 内 → キャッシュのコピーを即返す。
  // 2. force でなく、期限切れだが中身がある → コピーを即返し、裏で refresh()（`void` は Promise を待たないことを明示）。
  // 3. それ以外（強制、または空のキャッシュ）→ refresh() の完了を待って返す。
  function load(force = false): Promise<Model[]> {
    const fresh =
      loadedAt !== 0 && Date.now() - loadedAt < CATALOG_TTL_MS;
    if (!force && fresh) {
      return Promise.resolve([...models]);
    }
    // Stale-while-revalidate: keep /model instant on a known catalog and
    // refresh it in the background; only a cold cache awaits the fetch.
    // stale-while-revalidate: 既知のカタログがあれば /model を即座に表示し、更新は裏で行う。
    // キャッシュが空（コールド）のときだけ取得完了を待つ。
    if (!force && models.length > 0) {
      void refresh();
      return Promise.resolve([...models]);
    }
    return refresh();
  }

  // 【補足】`loading ??=` により、取得中に何度呼ばれても同じ Promise を共有する（同時リクエストの重複排除）。
  // 完了したら finally で loading を空に戻し、次回は新たに取得できるようにする。
  function refresh(): Promise<Model[]> {
    loading ??= (async () => {
      if (!(await hasConnectedAccount(client))) {
        // No account: keep the catalog empty so /model and the session gate
        // both see an unusable account.
        // アカウントなし: カタログを空にして、/model とセッション開始の門番の両方が「使えないアカウント」と判断できるようにする。
        writeModels(models, []);
        loadedAt = Date.now();
        return [];
      }
      try {
        const entries = await client.api.models.list();
        // Only the account's real catalog is listed; no synthetic entries.
        // アカウントの実際のカタログだけを載せる。合成したエントリは加えない。
        const next = entries.map(toQoderModel);
        writeModels(models, next);
        runLogger.debug(`[qoder-models] catalog loaded: ${next.length} models`);
      } catch (error) {
        runLogger.warn(
          `[qoder-models] catalog unavailable: ${error}`,
        );
        // Keep the last good catalog, otherwise stay empty: a fallback entry
        // here would make the gate consider the account usable.
        // 直前の正常なカタログがあればそれを維持し、無ければ空のままにする。
        // ここで代替エントリを入れると、門番がアカウントを使えると誤判定してしまう。
        if (models.length === 0) {
          writeModels(models, []);
        }
      }
      loadedAt = Date.now();
      return [...models];
    })().finally(() => {
      loading = undefined;
    });
    return loading;
  }

  return {
    listModels(options?: ModelListOptions): Promise<Model[]> {
      return load(options?.skipCache ?? false);
    },
    async getModel(key: string): Promise<Model | undefined> {
      const list = await load();
      return list.find((model) => model.key === key);
    },
  };
}

function writeModels(target: Model[], next: readonly Model[]): void {
  target.splice(0, target.length, ...next);
}

// 【補足】ログイン済み（authenticated）か、トークン更新が必要なだけ（refresh_required）なら「接続あり」とみなす。
// refresh_required でも、モデル一覧取得時に authValve.ts がトークンを更新できるため。状態取得の失敗は「接続なし」扱い。
async function hasConnectedAccount(client: QoderClient): Promise<boolean> {
  try {
    const status = await client.api.auth.getStatus();
    return (
      status.state === 'authenticated' || status.state === 'refresh_required'
    );
  } catch {
    return false;
  }
}

// 【補足】サーバーの既定 effort と既定コンテキスト長から、モデル選択時の初期設定を作る。どちらも無ければ undefined。
function buildDefaultModelConfig(
  entry: QoderModelCatalogEntry,
): ModelConfig | undefined {
  const effort = entry.reasoning?.defaultEffort;
  const reasoning =
    effort && isReasoningEffortLevel(effort) ? { effort } : undefined;
  const context =
    entry.defaultContextWindow !== undefined
      ? { contextWindow: entry.defaultContextWindow }
      : undefined;
  if (!reasoning && !context) {
    return undefined;
  }
  return {
    ...(reasoning ? { reasoning } : {}),
    ...(context ? { context } : {}),
  };
}

// 【補足】サポートする effort 一覧を決める。推論モデルでなければ空。サーバーが提示しなければ low/medium/high を既定とし、
// 無効化オプションがあれば先頭に 'none' を足す（既に含まれていれば重複させない）。
function mapEfforts(
  entry: QoderModelCatalogEntry,
): readonly ReasoningEffortLevel[] {
  if (!entry.isReasoning) {
    return [];
  }
  const advertised = (entry.reasoning?.efforts ?? []).filter(
    isReasoningEffortLevel,
  );
  const levels: readonly ReasoningEffortLevel[] =
    advertised.length > 0
      ? advertised
      : (['low', 'medium', 'high'] as const);
  return canDisableWithoutDuplicate(entry.reasoning, levels)
    ? ['none', ...levels]
    : levels;
}

function canDisableWithoutDuplicate(
  reasoning: QoderModelReasoningConfig | undefined,
  levels: readonly ReasoningEffortLevel[],
): boolean {
  return reasoning?.canDisable === true && !levels.includes('none');
}

function isReasoningEffortLevel(
  value: string,
): value is ReasoningEffortLevel {
  return (REASONING_EFFORTS as readonly string[]).includes(value);
}
