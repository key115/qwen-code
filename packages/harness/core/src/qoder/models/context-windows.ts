/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: モデルの「コンテキストウィンドウ（1 回のリクエストで扱える入力トークン数の上限）」
// について、サーバーのモデルカタログ値の解析・対応ウィンドウ一覧の算出・実際に使う値の決定を行う。
// - resolveContextWindow / getSupportedContextWindows は core/src/config/config.ts から呼ばれ、
//   会話の圧縮（compaction）判定やトークン上限の計算に使われる。
// - parseContextWindowConfig は cli/src/ui/commands/modelOptionsCommandUtils.ts（モデルオプション UI）から使われる。
// - getSupportedContextWindows は cli/src/ui/utils/contextWindow.ts（ウィンドウ選択 UI）でも使われる。

// 【補足】コンテキストウィンドウ情報を持ちうるモデル定義の最小形。
// サーバー JSON の snake_case と、内部で使う camelCase の両方を受け付けるため同じ意味のフィールドが 2 つずつある。
// `?:` は省略可能、`| null` は null も許す（JSON 由来のため）。
export interface ContextWindowCapableModel {
  available_context_windows?: readonly number[] | null;
  availableContextWindows?: readonly number[] | null;
  default_context_window?: number | null;
  defaultContextWindow?: number | null;
  max_input_tokens?: number | null;
  maxInputTokens?: number | null;
}

// 【補足】parseContextWindowConfig の結果。windows は昇順・重複なしの候補一覧、defaultWindow は既定値（あれば）。
export interface ParsedContextWindowConfig {
  windows: number[];
  defaultWindow?: number;
}

// 【補足】正の整数ならそのまま返し、それ以外（小数・0・負数・文字列など）は undefined にする。
function normalizeContextWindow(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0
    ? value
    : undefined;
}

// 【補足】サーバーが真偽値を true/false・1/0・'1'/'0' のどれで返しても解釈できるようにする。
function parseBoolean(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value;
  if (value === 1 || value === '1') return true;
  if (value === 0 || value === '0') return false;
  return undefined;
}

function getExplicitContextWindows(
  model: ContextWindowCapableModel | undefined,
): number[] | undefined {
  if (!model) return undefined;
  return normalizeContextWindows(
    model.available_context_windows ?? model.availableContextWindows,
  );
}

// 【補足】配列から正の整数だけを順序を保ったまま重複排除して取り出す。有効値が 0 件なら undefined。
export function normalizeContextWindows(value: unknown): number[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: number[] = [];
  const seen = new Set<number>();
  for (const item of value) {
    const parsed = normalizeContextWindow(item);
    if (parsed === undefined || seen.has(parsed)) continue;
    seen.add(parsed);
    out.push(parsed);
  }
  return out.length > 0 ? out : undefined;
}

// 【補足】サーバーのコンテキスト設定オブジェクトを解析する。想定する形の例:
//   { "128k": { "token_count": 128000, "is_default": true }, "1m": { "token_count": 1000000 } }
// 各値の token_count を集め（不正値は無視）、is_default が真のものを既定値とし、昇順に並べて返す。
// is_default が複数あれば最後に見つかったものが採用される。
export function parseContextWindowConfig(
  contextConfig: unknown,
): ParsedContextWindowConfig | undefined {
  if (!contextConfig || typeof contextConfig !== 'object') return undefined;

  const windows: number[] = [];
  const seen = new Set<number>();
  let defaultWindow: number | undefined;

  for (const config of Object.values(
    contextConfig as Record<string, unknown>,
  )) {
    if (!config || typeof config !== 'object') continue;
    const cfg = config as Record<string, unknown>;
    const tokenCount = normalizeContextWindow(cfg['token_count']);
    if (tokenCount === undefined) continue;

    if (!seen.has(tokenCount)) {
      seen.add(tokenCount);
      windows.push(tokenCount);
    }
    if (parseBoolean(cfg['is_default']) === true) {
      defaultWindow = tokenCount;
    }
  }

  if (windows.length === 0) return undefined;
  windows.sort((a, b) => a - b);
  return defaultWindow === undefined ? { windows } : { windows, defaultWindow };
}

// 【補足】モデルが選択肢として提供するウィンドウ一覧を返す。
//   1. available_context_windows が明示されていればそれを使う。
//   2. なければ max_input_tokens を上限として 128K・200K・上限値そのもの を候補にする
//      （上限を超える候補は除外）。例: 上限 160000 → [128000, 160000]。
//   3. どちらもなければ空配列。
// `128_000` の `_` は数値区切り（Java と同じ表記）。
export function getSupportedContextWindows(
  model: ContextWindowCapableModel | undefined,
): number[] {
  if (!model) return [];
  const configured = getExplicitContextWindows(model);
  if (configured) return configured;

  const maxInputTokens = normalizeContextWindow(
    model.max_input_tokens ?? model.maxInputTokens,
  );
  if (maxInputTokens === undefined) return [];

  const out: number[] = [];
  const add = (value: number) => {
    if (value > 0 && value <= maxInputTokens && !out.includes(value)) {
      out.push(value);
    }
  };
  add(128_000);
  add(200_000);
  add(maxInputTokens);
  return out;
}

/**
 * Resolve the context window that should actually be used for a model.
 *
 * - A configured window the model still supports is used as-is.
 * - A configured window the model no longer supports is discarded in favour of
 *   the model's default window — an invalid window is never clamped onto an
 *   equally invalid value.
 * - For an unknown model (no catalog entry) we can only best-effort clamp the
 *   configured value to `fallbackLimit`.
 * - With no usable configured window we fall back to the model's default
 *   window, then to `fallbackLimit`.
 *
 * 日本語
 * モデルで実際に使うべきコンテキストウィンドウを決定する。
 *
 * - 設定済みのウィンドウをモデルがまだサポートしていれば、そのまま使う。
 * - 設定済みのウィンドウをモデルがもうサポートしていなければ破棄し、モデルの既定ウィンドウを使う。
 *   無効なウィンドウを、同様に無効な値へ切り詰める（clamp）ことはしない。
 * - 未知のモデル（カタログに無い）の場合は、設定値を `fallbackLimit` に切り詰めるという
 *   ベストエフォートしかできない。
 * - 使える設定値がなければ、モデルの既定ウィンドウ、次に `fallbackLimit` にフォールバックする。
 *
 * 【補足】呼び出し元は core/src/config/config.ts（カタログのモデル定義・ユーザー設定値・容量上限を渡す）。
 * 例: モデルが [128000, 1000000] をサポート、既定 128000 の場合
 *   configured=1000000 → 1000000 / configured=500000 → 128000（既定へ）/ 未設定 → 128000。
 */
export function resolveContextWindow(
  model: ContextWindowCapableModel | undefined,
  configured: number | undefined,
  fallbackLimit: number,
): number {
  if (configured !== undefined) {
    if (model && supportsContextWindow(model, configured)) {
      return configured;
    }
    if (!model) {
      return Math.min(configured, fallbackLimit);
    }
    // Known model but the configured window is no longer a valid option →
    // fall back to the model's default window below.
    // （訳）既知のモデルだが、設定済みウィンドウがもう有効な選択肢ではない → 下でモデルの既定ウィンドウにフォールバックする。
  }
  // 【補足】`!= null` は null と undefined の両方を弾く（JS の緩い比較を意図的に使う慣用句）。
  const defaultWindow =
    model?.default_context_window ?? model?.defaultContextWindow;
  if (defaultWindow != null && supportsContextWindow(model, defaultWindow)) {
    return defaultWindow;
  }
  return fallbackLimit;
}

// 【補足】指定ウィンドウがモデルで使えるかを判定する。明示リストがあればその中に含まれるか、
// なければ max_input_tokens 以下か。上限情報が一切ないモデルでは（判定材料がないので）true を返す。
export function supportsContextWindow(
  model: ContextWindowCapableModel | undefined,
  contextWindow: number,
): boolean {
  const normalized = normalizeContextWindow(contextWindow);
  if (normalized === undefined) return false;
  const configured = getExplicitContextWindows(model);
  if (configured) return configured.includes(normalized);

  const maxInputTokens = normalizeContextWindow(
    model?.max_input_tokens ?? model?.maxInputTokens,
  );
  return maxInputTokens === undefined || normalized <= maxInputTokens;
}
