/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * The single definition point for the insight pipeline's date basis.
 *
 * Convention: **local time** (issue #6835 decision). A "day" and an "hour"
 * are the viewer's local calendar day and wall-clock hour — the correct
 * semantics for a personal activity tracker, and the basis the
 * active-hours histogram and the ASCII heatmap renderer already used.
 * Every producer and consumer of day keys must go through these helpers;
 * if the convention is ever revisited, this file is the only place that
 * changes.
 *
 * The web renderer (packages/web-templates/src/insight) cannot import
 * this module across the package boundary; it carries a same-shaped twin
 * in `src/insight/src/dates.ts` — keep the two in sync.
 *
 * 日本語
 * insight（利用状況レポート）パイプラインにおける「日付の基準」を定義する唯一の場所。
 *
 * 規約: **ローカル時刻**（issue #6835 での決定）。「日」と「時」は閲覧者のローカルな暦日と
 * 壁時計の時刻を指す。これは個人の活動トラッカーとして正しい意味論であり、アクティブ時間帯の
 * ヒストグラムや ASCII ヒートマップ描画がすでに採用していた基準でもある。
 * 日付キーを生成・消費する箇所はすべてこのヘルパーを経由すること。規約を見直す場合も
 * 変更するのはこのファイルだけで済む。
 *
 * Web 側の描画（packages/web-templates/src/insight）はパッケージ境界を越えてこのモジュールを
 * import できないため、`src/insight/src/dates.ts` に同じ形の双子を持っている。両者を同期させること。
 */

// 【補足】このファイルの役割: insight 機能（/insight コマンド）で使う日付キー（YYYY-MM-DD）と
// 時間帯（0–23 時）の算出をローカル時刻で統一するための小さなユーティリティ群。
// 主な利用元:
// - packages/cli/src/services/insight/generators/DataProcessor.ts（ヒートマップ・連続日数・
//   アクティブ時間帯の集計）
// - packages/cli/src/services/insight/generators/StaticInsightGenerator.ts（出力ファイル名の日付部分）
// - packages/cli/src/ui/utils/asciiCharts.ts（ターミナル向け ASCII ヒートマップ描画）
// Java の LocalDate に相当する型が JS 標準には無いため、Date を文字列キーに変換して扱っている。

/** Keys an instant by its local calendar day as `YYYY-MM-DD`. （ある瞬間をローカルの暦日 `YYYY-MM-DD` 形式のキーに変換する。） */
export function dayKey(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * Parses a `YYYY-MM-DD` day key to local midnight of that day. Local
 * construction (`new Date(y, m-1, d)`) rather than `new Date(key)`: the
 * latter parses as UTC midnight, which a subsequent local normalization
 * shifts to the previous day in negative-offset timezones.
 *
 * 日本語
 * `YYYY-MM-DD` 形式の日付キーを、その日のローカル午前 0 時の Date に変換する。
 * `new Date(key)` ではなくローカル構築（`new Date(y, m-1, d)`）を使う理由: 前者は UTC の午前 0 時として
 * 解釈されるため、その後ローカル基準で正規化すると、UTC より遅れたタイムゾーン（負のオフセット、
 * 例: アメリカ大陸）では前日にずれてしまうから。
 * 【補足】JS の Date の月は 0 始まり（0=1月）なので `m - 1` している（Java の旧 Calendar と同じ癖）。
 */
export function parseDayKey(key: string): Date {
  const [y, m, d] = key.split('-').map(Number);
  return new Date(y, m - 1, d);
}

/** The local day key of `now` (injectable for tests). （`now` のローカル日付キー。テスト用に `now` を注入可能。） */
export function todayKey(now: Date = new Date()): string {
  return dayKey(now);
}

/** Buckets an instant by its local wall-clock hour (0–23). （ある瞬間をローカルの時刻（0〜23 時）で分類する。） */
export function hourOfDay(date: Date): number {
  return date.getHours();
}
