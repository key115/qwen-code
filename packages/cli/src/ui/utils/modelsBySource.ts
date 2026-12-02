/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  ModelMetrics,
  ModelMetricsCore,
  SessionMetrics,
} from '@qwen-code/qwen-code-core/telemetry/uiTelemetry.js';
import { MAIN_SOURCE } from '@qwen-code/qwen-code-core/utils/subagentNameContext.js';

// 【補足】このファイルの役割: セッション統計（/stats 等）の「モデルごとのメトリクス」を、
// 呼び出し元（メインエージェント / サブエージェント名 = source）別にも分けて表示できるよう、
// 表示用の平坦なリストに変換する。
// 呼び出し元: ui/components/StatsDisplay.tsx（行として表示）、ui/components/ModelStatsDisplay.tsx
// （列として表示）、ui/opentui/item-projection.ts（OpenTUI 版の統計表示）。
// 元データは packages/core/src/telemetry/uiTelemetry.ts の SessionMetrics.models で、
// 各モデルが bySource（source 名 → メトリクス）を持つ。MAIN_SOURCE はメインエージェントを表す source 名。

/**
 * One entry in the flattened view of the `models` metric map. Each entry
 * corresponds to a single row (in `StatsDisplay`) or column (in
 * `ModelStatsDisplay`).
 *
 * 日本語
 * `models` メトリクスのマップを平坦化したビューの 1 エントリ。各エントリは `StatsDisplay` では
 * 1 行、`ModelStatsDisplay` では 1 列に対応する。
 */
export interface ModelSourceEntry {
  /**
   * Stable React key built from the raw model name + source. Guaranteed
   * unique across the returned array, even when two raw model names
   * normalize to the same display label (e.g. `foo` and `foo-001`).
   *
   * 日本語
   * 生のモデル名 + source から作る安定した React の key。2 つの生のモデル名が同じ表示ラベルに
   * 正規化される場合（例: `foo` と `foo-001`）でも、返す配列内で一意であることが保証される。
   */
  key: string;
  /**
   * Display label. Either the bare (possibly normalized) model name for
   * the single-source collapse case, or `${modelName} (${source})` when
   * the model has any non-main source.
   *
   * 日本語
   * 表示ラベル。source が 1 つにまとめられる（折りたたむ）場合は（正規化済みの可能性がある）
   * モデル名のみ、main 以外の source がある場合は `${modelName} (${source})` になる。
   */
  label: string;
  /** Backing metrics — either the model aggregate or one source bucket. （元になるメトリクス。モデル全体の集計値か、1 つの source 分のどちらか） */
  metrics: ModelMetricsCore;
  // 【補足】課金対象の出力トークン数（任意）。SessionMetrics.billableOutputTokens から該当分を取り出したもの。
  billableOutputTokens?: number;
}

/**
 * Flattens `SessionMetrics.models` into a list of `(label, metrics)` entries
 * suitable for rendering one per row/column.
 *
 * Rules (matching the design doc `3215-subagent-stats-attribution.md`):
 * - Collapse is decided **session-wide**: if NO model in the entire session
 *   has any non-main source, every row renders with the plain model name
 *   (existing UX preserved).
 * - If ANY model in the session has a non-main source, EVERY row across
 *   ALL models renders with a `${model} (${source})` label — including the
 *   `(main)` rows — so the user can directly compare attribution across the
 *   whole stats panel. This matches the issue mockup, which shows
 *   `qwen-max (main)` alongside `qwen-plus (researcher)`.
 * - Within the split case, sources under a given model are sorted with
 *   `MAIN_SOURCE` first (if present), then the rest alphabetically.
 * - Models with zero requests (aggregate) are omitted.
 * - If `bySource` is somehow empty (defensive — callers shouldn't hit this),
 *   fall back to the aggregate row with the plain model name.
 *
 * 日本語
 * `SessionMetrics.models` を、行／列ごとに 1 つずつ描画するのに適した `(label, metrics)` の
 * エントリ一覧に平坦化する。
 *
 * ルール（設計ドキュメント `3215-subagent-stats-attribution.md` に準拠）:
 * - 折りたたむかどうかは**セッション全体**で決める: セッション内のどのモデルにも main 以外の
 *   source が無ければ、すべての行をモデル名だけで描画する（従来の表示を維持）。
 * - セッション内のいずれかのモデルに main 以外の source があれば、全モデルのすべての行を
 *   `${model} (${source})` のラベルで描画する（`(main)` の行も含む）。これにより、統計パネル全体で
 *   どこが何を使ったか（attribution）を直接比較できる。`qwen-plus (researcher)` と並んで
 *   `qwen-max (main)` を表示している issue のモックアップとも一致する。
 * - 分割表示の場合、各モデル内の source は `MAIN_SOURCE` を先頭（あれば）に、残りをアルファベット順に並べる。
 * - リクエスト数（集計）が 0 のモデルは省略する。
 * - 万一 `bySource` が空なら（防御的な処理。呼び出し側では通常起こらない）、モデル名だけの
 *   集計行にフォールバックする。
 *
 * @param models モデル名 → メトリクスのマップ（SessionMetrics.models）
 * @param billableOutputTokens 課金対象の出力トークン数（モデル別・source 別）。任意
 * 【補足】`SessionMetrics['billableOutputTokens']` はインデックスアクセス型で、型のプロパティの型を取り出す
 * TS の構文（Java には無い）。
 */
export function flattenModelsBySource(
  models: Record<string, ModelMetrics>,
  billableOutputTokens?: SessionMetrics['billableOutputTokens'],
): ModelSourceEntry[] {
  const sessionHasNonMainSource = Object.values(models).some((modelMetrics) =>
    Object.keys(modelMetrics.bySource).some((source) => source !== MAIN_SOURCE),
  );

  const result: ModelSourceEntry[] = [];

  for (const [modelName, modelMetrics] of Object.entries(models)) {
    if (modelMetrics.api.totalRequests <= 0) continue;

    const displayName = normalizeModelName(modelName);
    const sourceNames = Object.keys(modelMetrics.bySource);

    if (sourceNames.length === 0) {
      result.push({
        key: modelName,
        label: displayName,
        metrics: modelMetrics,
        billableOutputTokens: billableOutputTokens?.[modelName]?.total,
      });
      continue;
    }

    if (!sessionHasNonMainSource) {
      // Collapse session-wide: only main sources exist, render aggregate
      // with plain model names so the existing UX is preserved.
      //
      // 日本語
      // セッション全体で折りたたむ: main の source しか存在しないので、従来の表示を保つため
      // モデル名だけのラベルで集計値を描画する。
      result.push({
        key: modelName,
        label: displayName,
        metrics: modelMetrics.bySource[MAIN_SOURCE] ?? modelMetrics,
        billableOutputTokens: billableOutputTokens?.[modelName]?.total,
      });
      continue;
    }

    // 【補足】分割表示: source ごとに 1 エントリ。key は "モデル名::source" で一意にする。
    const sortedSources = sortSources(sourceNames);
    for (const source of sortedSources) {
      result.push({
        key: `${modelName}::${source}`,
        label: `${displayName} (${source})`,
        metrics: modelMetrics.bySource[source],
        billableOutputTokens:
          billableOutputTokens?.[modelName]?.bySource[source],
      });
    }
  }

  return result;
}

/**
 * Strips the Gemini `-001` version suffix from model names for display.
 * Historically the StatsDisplay summary table normalized model names this
 * way; keep the behavior but apply it to the model portion only so subagent
 * names that happen to contain `-001` are not mangled.
 *
 * 日本語
 * 表示用に、モデル名から Gemini の `-001` バージョン接尾辞を取り除く。以前から StatsDisplay の
 * 集計表はこの方法でモデル名を正規化していた。その挙動は維持しつつ、たまたま `-001` を含む
 * サブエージェント名が壊れないよう、モデル名の部分にだけ適用する。
 * 【補足】String.replace に文字列を渡すと最初の 1 箇所だけが置換される（末尾に限らない）。
 */
function normalizeModelName(modelName: string): string {
  return modelName.replace('-001', '');
}

/**
 * `MAIN_SOURCE` first (if present), then the rest alphabetically.
 *
 * 日本語
 * `MAIN_SOURCE` を（あれば）先頭に、残りをアルファベット順に並べる。
 * 【補足】localeCompare はロケールを考慮した文字列比較（Java の Collator に近い）。
 */
function sortSources(sources: string[]): string[] {
  const main: string[] = [];
  const rest: string[] = [];
  for (const source of sources) {
    if (source === MAIN_SOURCE) {
      main.push(source);
    } else {
      rest.push(source);
    }
  }
  rest.sort((a, b) => a.localeCompare(b));
  return [...main, ...rest];
}
