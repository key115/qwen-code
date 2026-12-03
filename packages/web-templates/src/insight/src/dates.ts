/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Local-time day keys for the insight web renderer.
 *
 * Same-shaped twin of `packages/cli/src/services/insight/dates.ts` — the
 * single definition point of the insight date convention (local time,
 * issue #6835 decision). This package cannot import from the cli package,
 * so keep the two files in sync: heatmap keys produced there are looked
 * up here, and both sides must key by the viewer's local calendar day.
 *
 * 日本語
 * insight の Web レンダラー用に、ローカル時刻基準の「日付キー」を扱う。
 *
 * `packages/cli/src/services/insight/dates.ts` と同じ形の双子ファイル。あちらが
 * insight の日付規約（ローカル時刻を使う。issue #6835 で決定）の唯一の定義元。
 * このパッケージは cli パッケージから import できないため、2 つのファイルを手動で
 * 同期させること。cli 側で作られたヒートマップ（heatmap）のキーをこちらで引くので、
 * 両側とも「閲覧者のローカルのカレンダー日」でキーを作らなければならない。
 *
 * 【補足】このファイルの役割: App.tsx・Charts.tsx・ShareCard.tsx から import され、
 * ヒートマップや連続日数（streak）の表示で日付 ⇔ 文字列キーを変換する。
 * UTC とローカルが混ざると、タイムゾーンによって 1 日ずれたマスに色が付くといった
 * 不具合になるため、変換をここに集約している。
 */

/** Keys an instant by its local calendar day as `YYYY-MM-DD`. （ある時刻を、ローカルのカレンダー日で `YYYY-MM-DD` 形式のキーにする） */
// 【補足】getMonth() は 0 始まり（1 月 = 0）なので +1 している。toISOString() を使わないのは
// UTC 基準になってしまうため。
export function dayKey(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * Parses a `YYYY-MM-DD` day key to local midnight of that day. Local
 * construction rather than `new Date(key)`: the latter parses as UTC
 * midnight, which lands on the previous local day for negative-offset
 * viewers.
 *
 * 日本語
 * `YYYY-MM-DD` の日付キーを、その日のローカル時刻 0 時の Date に変換する。
 * `new Date(key)` を使わずローカル時刻で組み立てるのは、前者が UTC の 0 時として
 * 解釈され、UTC より遅れたタイムゾーン（マイナスオフセット。例: 米国）の閲覧者では
 * 前日の日付になってしまうため。
 * 【補足】`new Date(y, m - 1, d)` は Java の LocalDate.of(y, m, d) をローカル 0 時に
 * したものに相当する（月は 0 始まりなので -1）。
 */
export function parseDayKey(key: string): Date {
  const [y, m, d] = key.split('-').map(Number);
  return new Date(y, m - 1, d);
}
