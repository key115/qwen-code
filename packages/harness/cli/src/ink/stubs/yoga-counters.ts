/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

// 【補足】このファイルの役割: Yoga（Flexbox レイアウトエンジン）のレイアウト統計を返す関数の代替実装。
// 呼び出し元: packages/harness/cli/src/ink/ink.tsx と reconciler.ts（デバッグ・性能計測用の数値取得）。
// 値は常に 0 のまま変化しない。
// Yoga counter tracking stub
// The engine's custom yoga fork tracks layout stats internally.
// With npm yoga-layout, we provide no-op counters.
// Yoga の計測カウンターの代替実装。
// エンジンの独自フォークは内部でレイアウト統計を記録するが、npm の yoga-layout では何もしないカウンターを用意する。

let _visited = 0;
let _measured = 0;
let _cacheHits = 0;
let _liveNodes = 0;

// 【補足】戻り値のオブジェクト型をインラインで書いている（Java なら専用クラスを作るところを、構造的型付けで済ませる TypeScript の書き方）。
// visited=走査ノード数、measured=測定関数の呼び出し数、cacheHits=キャッシュ命中数、live=生存ノード数。ここでは常に 0。
export function getYogaCounters(): {
  visited: number;
  measured: number;
  cacheHits: number;
  live: number;
} {
  return {
    visited: _visited,
    measured: _measured,
    cacheHits: _cacheHits,
    live: _liveNodes,
  };
}

// 【補足】レイアウト計算にかかった時間を記録する関数の代替。引数は受け取るだけで何もしない。
// ink.tsx は同名の関数を reconciler.ts から import しており、このスタブ版は現時点では使われていない。
export function recordYogaMs(_ms: number): void {
  // No-op: npm yoga-layout doesn't expose per-layout timing
  // npm の yoga-layout はレイアウトごとの計測時間を公開しないので何もしない。
}
