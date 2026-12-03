/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ゲートウェイの /api/v3/model/list?categories=qcode の応答 JSON（snake_case、形が不定）を検証し、
// アプリ内で扱いやすいモデルカタログ型 QoderModelCatalogEntry（camelCase）へ変換する。
// 呼び出し元: client/impl/models/models.ts の list()。変換結果は model-resolver.ts でホストの Model 型へさらに変換される。
// 方針: 個々のエントリが壊れていても全体を失敗させず、そのエントリだけ捨てる（トップレベルの形が不正な場合のみ例外）。

/** Effort options advertised by the server for a reasoning model. （推論（reasoning）モデルについてサーバーが提示する思考レベル（effort）の選択肢。） */
export interface QoderModelReasoningConfig {
  /** Effort levels in server order. （サーバーが返した順の effort レベル一覧。） */
  readonly efforts: readonly string[];
  /** Server default effort, when one is marked. （サーバーが既定として印を付けた effort。あれば。） */
  readonly defaultEffort?: string;
  /** Whether the server advertises an explicit disable option. （思考を明示的に無効化する選択肢をサーバーが提示しているか。） */
  readonly canDisable: boolean;
}

/**
 * One qcode model as advertised by the gateway. This is the catalog view, not
 * the host's `Model` DTO: capabilities and context tiers are mapped by the
 * provider adapter when the catalog is registered.
 *
 * 日本語
 * ゲートウェイが提示する qcode モデル 1 件。これはカタログとしての見え方であり、ホストの `Model` DTO ではない。
 * 機能やコンテキスト長の段階は、カタログを登録するときにプロバイダーアダプター（model-resolver.ts の toQoderModel()）が対応付ける。
 */
export interface QoderModelCatalogEntry {
  readonly key: string;
  readonly displayName: string;
  readonly enabled: boolean;
  readonly isDefault: boolean;
  readonly isVision: boolean;
  readonly isReasoning: boolean;
  /** Selectable context tiers in ascending order; empty when not advertised. （選べるコンテキスト長（トークン数）の段階を昇順で。提示されていなければ空配列。） */
  readonly contextWindows: readonly number[];
  readonly defaultContextWindow?: number;
  readonly maxInputTokens?: number;
  readonly maxOutputTokens?: number;
  readonly reasoning?: QoderModelReasoningConfig;
}

export class QoderModelCatalogError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'QoderModelCatalogError';
  }
}

/**
 * Map the `/api/v3/model/list?categories=qcode` response body onto the
 * catalog view. Unknown entries are dropped rather than failing the catalog.
 *
 * 日本語
 * `/api/v3/model/list?categories=qcode` の応答本文をカタログ形式に変換する。
 * 解釈できないエントリはカタログ全体を失敗させず、そのエントリだけ捨てる。
 * 【補足】応答の想定形: `{ "qcode": [ { "key": "...", "display_name": "...", "is_default": true, ... }, ... ] }`。
 * filter の `(entry): entry is QoderModelCatalogEntry` は型ガードで、undefined を除いた配列の型を
 * QoderModelCatalogEntry[] に絞り込むために書いている。
 */
export function mapQoderModelCatalog(
  body: unknown,
): QoderModelCatalogEntry[] {
  if (!isRecord(body) || !Array.isArray(body['qcode'])) {
    throw new QoderModelCatalogError(
      'Qoder model list returned an invalid response.',
    );
  }
  return body['qcode']
    .map((entry) => toCatalogEntry(entry))
    .filter((entry): entry is QoderModelCatalogEntry => entry !== undefined);
}

// 【補足】1 エントリの変換。key が無い、または enable === false のモデルは除外する（undefined を返す）。
// サーバーのフラグ is_vl（vision-language＝画像入力対応）は isVision に、is_reasoning は isReasoning に対応する。
function toCatalogEntry(value: unknown): QoderModelCatalogEntry | undefined {
  if (!isRecord(value)) return undefined;
  const key = readString(value['key']);
  if (!key || value['enable'] === false) return undefined;

  const context = resolveContextWindows(value);
  const maxInputTokens = positiveInteger(value['max_input_tokens']);
  const maxOutputTokens = positiveInteger(value['max_output_tokens']);
  const reasoning = resolveReasoning(value['thinking_config']);
  return {
    key,
    displayName: readString(value['display_name']) ?? key,
    enabled: true,
    isDefault: value['is_default'] === true,
    isVision: value['is_vl'] === true,
    isReasoning: value['is_reasoning'] === true,
    contextWindows: context.windows,
    ...(context.defaultWindow !== undefined
      ? { defaultContextWindow: context.defaultWindow }
      : {}),
    ...(maxInputTokens !== undefined ? { maxInputTokens } : {}),
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    ...(reasoning ? { reasoning } : {}),
  };
}

// 【補足】thinking_config から effort の選択肢を取り出す。想定形の例:
//   { "enabled": { "efforts": { "low": {}, "high": { "is_default": true } } }, "disabled": {} }
//   → { efforts: ['low', 'high'], defaultEffort: 'high', canDisable: true }
// effort も無効化オプションも無ければ undefined（＝思考設定なし）を返す。
function resolveReasoning(
  value: unknown,
): QoderModelReasoningConfig | undefined {
  if (!isRecord(value)) return undefined;
  const enabled = isRecord(value['enabled']) ? value['enabled'] : undefined;
  const effortsRecord =
    enabled && isRecord(enabled['efforts']) ? enabled['efforts'] : undefined;
  const efforts: string[] = [];
  let defaultEffort: string | undefined;

  if (effortsRecord) {
    for (const [level, config] of Object.entries(effortsRecord)) {
      if (!level.trim()) continue;
      efforts.push(level);
      if (
        defaultEffort === undefined &&
        isRecord(config) &&
        config['is_default'] === true
      ) {
        defaultEffort = level;
      }
    }
  }

  const canDisable = isRecord(value['disabled']);
  if (efforts.length === 0 && !canDisable) {
    return undefined;
  }
  return {
    efforts,
    ...(defaultEffort !== undefined ? { defaultEffort } : {}),
    canDisable,
  };
}

// 【補足】context_config の各段階（tier）の token_count を集め、重複を除いて昇順に並べる。
// 既定値は default_context_window を優先し、無ければ is_default が付いた最初の段階を使う。
function resolveContextWindows(value: Record<string, unknown>): {
  windows: number[];
  defaultWindow?: number;
} {
  const windows = new Set<number>();
  let defaultWindow = positiveInteger(value['default_context_window']);

  const contextConfig = value['context_config'];
  if (isRecord(contextConfig)) {
    for (const tier of Object.values(contextConfig)) {
      if (!isRecord(tier)) continue;
      const tokens = positiveInteger(tier['token_count']);
      if (tokens === undefined) continue;
      windows.add(tokens);
      if (defaultWindow === undefined && tier['is_default'] === true) {
        defaultWindow = tokens;
      }
    }
  }

  return {
    windows: [...windows].sort((a, b) => a - b),
    ...(defaultWindow !== undefined ? { defaultWindow } : {}),
  };
}

// 【補足】以下は unknown 型の値を安全に読むための小さな検証関数群（JSON の型が保証されないため）。
function positiveInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
    ? value
    : undefined;
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
