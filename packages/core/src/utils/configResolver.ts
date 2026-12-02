/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Generic multi-source configuration resolver utilities.
 *
 * This module provides reusable tools for resolving configuration values
 * from multiple sources (CLI, env, settings, etc.) with priority ordering
 * and source tracking.
 *
 * 日本語
 * 汎用的な複数ソースの設定値解決（configuration resolver）ユーティリティ。
 *
 * このモジュールは、複数のソース（CLI 引数・環境変数・settings ファイルなど）から優先順位に従って
 * 設定値を決定し、その値がどこから来たか（ソース）を追跡するための再利用可能な道具を提供する。
 *
 * 【補足】このファイルの役割: 「最初に値が見つかった層が勝つ」というレイヤー方式で設定値を決め、
 * 同時に出所（ConfigSource）を記録する。出所はデバッグや UI 表示で
 * 「この値は --model 由来」「OPENAI_MODEL 環境変数由来」と説明するのに使われる。
 * 主な呼び出し元: packages/core/src/models/modelConfigResolver.ts（モデル・API キー・baseUrl などの解決）、
 * packages/core/src/core/contentGenerator.ts、packages/core/src/models/types.ts（型の利用）。
 */

/**
 * Known source kinds for configuration values.
 * Extensible for domain-specific needs.
 *
 * 日本語
 * 設定値の既知のソース種別。ドメイン固有の必要に応じて拡張できる。
 * 【補足】文字列リテラルのユニオン型。'computed' は他の値から算出された値、'programmatic' は
 * 実行時にコードから設定された値（例: packages/core/src/models/modelsConfig.ts の setModel() によるモデル切り替え）を表す。
 */
export type ConfigSourceKind =
  | 'cli'
  | 'env'
  | 'settings'
  | 'modelProviders'
  | 'default'
  | 'computed'
  | 'programmatic'
  | 'unknown';

/**
 * Source metadata for a configuration value.
 * Tracks where the value came from for debugging and UI display.
 *
 * 日本語
 * 設定値のソースに関するメタデータ。デバッグや UI 表示のために、値がどこから来たかを追跡する。
 */
export interface ConfigSource {
  /** The kind/category of the source （ソースの種別・カテゴリ） */
  kind: ConfigSourceKind;
  /** Additional detail about the source (e.g., '--model' for CLI) （ソースに関する追加情報。例: CLI なら '--model'） */
  detail?: string;
  /** Environment variable key if kind is 'env' （kind が 'env' の場合の環境変数名） */
  envKey?: string;
  /** Settings path if kind is 'settings' (e.g., 'model.name') （kind が 'settings' の場合の設定パス。例: 'model.name'） */
  settingsPath?: string;
  /** Auth type if relevant (for modelProviders) （関係する場合の認証種別。modelProviders 用） */
  authType?: string;
  /** Model ID if relevant (for modelProviders) （関係する場合のモデル ID。modelProviders 用） */
  modelId?: string;
  /** Indirect source - when a value is derived via another source （間接ソース。値が別のソース経由で導出された場合に使う） */
  // 【補足】Omit<ConfigSource, 'via'> は ConfigSource から via を除いた型。via の入れ子を 1 段に制限している。
  via?: Omit<ConfigSource, 'via'>;
}

/**
 * Map of field names to their sources
 *
 * 日本語
 * フィールド名からそのソースへのマップ。
 * 【補足】Record<string, ConfigSource> は Java の Map<String, ConfigSource> に相当するプレーンオブジェクト型。
 */
export type ConfigSources = Record<string, ConfigSource>;

/**
 * A configuration layer represents a potential source for a value.
 * Layers are evaluated in priority order (first non-undefined wins).
 *
 * 日本語
 * 設定レイヤーは、ある値の候補となる 1 つのソースを表す。
 * レイヤーは優先順位の順に評価される（最初の undefined でない値が採用される）。
 * 【補足】実際の判定（isValuePresent）では null と空白のみの文字列も「値なし」として扱われる。
 */
export interface ConfigLayer<T> {
  /** The value from this layer (undefined means not present) （この層の値。undefined は「値なし」を意味する） */
  value: T | undefined;
  /** Source metadata for this layer （この層のソースメタデータ） */
  source: ConfigSource;
}

/**
 * Result of resolving a single field
 *
 * 日本語
 * 単一フィールドを解決した結果。
 */
export interface ResolvedField<T> {
  /** The resolved value （解決された値） */
  value: T;
  /** Source metadata indicating where the value came from （値の出所を示すソースメタデータ） */
  source: ConfigSource;
}

/**
 * Resolve a single configuration field from multiple layers.
 *
 * Layers are evaluated in order. The first layer with a defined,
 * non-empty value wins. If no layer has a value, the default is used.
 *
 * 日本語
 * 複数のレイヤーから単一の設定フィールドを解決する。
 *
 * レイヤーは順番に評価される。定義済みで空でない値を持つ最初のレイヤーが採用される。
 * どのレイヤーにも値が無ければ既定値が使われる。
 *
 * @param layers - Configuration layers in priority order (highest first) （優先順位順の設定レイヤー。先頭が最優先）
 * @param defaultValue - Default value if no layer provides one （どのレイヤーも値を持たない場合の既定値）
 * @param defaultSource - Source metadata for the default value （既定値のソースメタデータ）
 * @returns The resolved value and its source （解決された値とそのソース）
 *
 * @example
 * ```typescript
 * const model = resolveField(
 *   [
 *     { value: argv.model, source: { kind: 'cli', detail: '--model' } },
 *     { value: env['OPENAI_MODEL'], source: { kind: 'env', envKey: 'OPENAI_MODEL' } },
 *     { value: settings.model, source: { kind: 'settings', settingsPath: 'model.name' } },
 *   ],
 *   'default-model',
 *   { kind: 'default', detail: 'default-model' }
 * );
 * ```
 */
export function resolveField<T>(
  layers: Array<ConfigLayer<T>>,
  defaultValue: T,
  defaultSource: ConfigSource = { kind: 'default' },
): ResolvedField<T> {
  for (const layer of layers) {
    if (isValuePresent(layer.value)) {
      return { value: layer.value, source: layer.source };
    }
  }
  return { value: defaultValue, source: defaultSource };
}

/**
 * Resolve a field that may not have a default (optional field).
 *
 *
 * 日本語
 * 既定値を持たない（任意の）フィールドを解決する。
 *
 * @param layers - Configuration layers in priority order （優先順位順の設定レイヤー）
 * @returns The resolved value and source, or undefined if not found （解決された値とソース。見つからなければ undefined）
 */
export function resolveOptionalField<T>(
  layers: Array<ConfigLayer<T>>,
): ResolvedField<T> | undefined {
  for (const layer of layers) {
    if (isValuePresent(layer.value)) {
      return { value: layer.value, source: layer.source };
    }
  }
  return undefined;
}

/**
 * Check if a value is "present" (not undefined, not null, not empty string).
 *
 *
 * 日本語
 * 値が「存在する」か（undefined でも null でも空文字列でもない）を判定する。
 *
 * @param value - The value to check （判定対象の値）
 * @returns true if the value should be considered present （存在するとみなすべきなら true）
 * 【補足】戻り値の `value is T` は型述語（type predicate）。true を返した分岐では呼び出し側で
 * value が T 型に絞り込まれる（Java にはない、TypeScript 独自の型ガード機能）。
 */
function isValuePresent<T>(value: T | undefined | null): value is T {
  if (value === undefined || value === null) {
    return false;
  }
  // Treat empty strings as not present
  // 空文字列（空白のみも含む）は値なしとして扱う
  if (typeof value === 'string' && value.trim() === '') {
    return false;
  }
  return true;
}

/**
 * Create a CLI source descriptor
 *
 * 日本語
 * CLI ソースの記述子を作る。
 */
export function cliSource(detail: string): ConfigSource {
  return { kind: 'cli', detail };
}

/**
 * Create an environment variable source descriptor
 *
 * 日本語
 * 環境変数ソースの記述子を作る。
 */
function envSource(envKey: string): ConfigSource {
  return { kind: 'env', envKey };
}

/**
 * Create a settings source descriptor
 *
 * 日本語
 * settings ソースの記述子を作る。
 */
export function settingsSource(settingsPath: string): ConfigSource {
  return { kind: 'settings', settingsPath };
}

/**
 * Create a modelProviders source descriptor
 *
 * 日本語
 * modelProviders ソースの記述子を作る。
 */
export function modelProvidersSource(
  authType: string,
  modelId: string,
  detail?: string,
): ConfigSource {
  return { kind: 'modelProviders', authType, modelId, detail };
}

/**
 * Create a default value source descriptor
 *
 * 日本語
 * 既定値ソースの記述子を作る。
 */
export function defaultSource(detail?: string): ConfigSource {
  return { kind: 'default', detail };
}

/**
 * Create a computed value source descriptor
 *
 * 日本語
 * 算出値ソースの記述子を作る。
 */
export function computedSource(detail?: string): ConfigSource {
  return { kind: 'computed', detail };
}

/**
 * Create a layer from an environment variable
 *
 * 日本語
 * 環境変数からレイヤーを作る。
 * 【補足】transform を渡すと文字列を任意の型（数値・真偽値など）に変換する。渡さない場合は
 * 文字列のまま T として扱う（`as unknown as T` は型チェックを回避する二段キャストで、
 * T の既定が string なので通常は問題ない）。環境変数が未設定なら value は undefined（= 値なし）。
 */
export function envLayer<T = string>(
  env: Record<string, string | undefined>,
  key: string,
  transform?: (value: string) => T,
): ConfigLayer<T> {
  const rawValue = env[key];
  const value =
    rawValue !== undefined
      ? transform
        ? transform(rawValue)
        : (rawValue as unknown as T)
      : undefined;
  return {
    value,
    source: envSource(key),
  };
}

/**
 * Create a layer with a static value and source
 *
 * 日本語
 * 静的な値とソースからレイヤーを作る。
 */
export function layer<T>(
  value: T | undefined,
  source: ConfigSource,
): ConfigLayer<T> {
  return { value, source };
}
