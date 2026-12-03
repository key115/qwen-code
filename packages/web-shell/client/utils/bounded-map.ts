/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Sets `key` to `value`, marks it most-recently-used, and evicts
 * least-recently-used entries while the map exceeds `cap`. Callers own the
 * cap because legitimate budgets differ per cache.
 *
 * 日本語
 * `key` に `value` を設定してそのキーを「最近使った」扱いにし、マップの件数が `cap` を
 * 超えている間は最も長く使われていない（LRU: least-recently-used）エントリを削除する。
 * 適切な上限値はキャッシュごとに異なるので、上限は呼び出し側が決める。
 * 【補足】JavaScript の Map は挿入順を保持する（Java の LinkedHashMap に近い）ため、
 * 先頭のキー = 最も古いキーとして LRU キャッシュを簡易実装できる。
 * 長時間開きっぱなしのタブでキャッシュが無限に増えてメモリを圧迫しないようにする目的。
 * 主な呼び出し元: App.tsx、hooks/useSessionArtifacts.ts、daemon/workspace/DaemonWorkspaceProvider.tsx。
 */
export function setBoundedMapEntry<V>(
  map: Map<string, V>,
  key: string,
  value: V,
  cap: number,
): void {
  // delete + set moves an existing key to the newest position; Map.set alone
  // keeps it in place, which would let the eviction loop below remove a live,
  // frequently re-recorded key.
  // delete してから set すると既存キーが最新の位置へ移動する。Map.set だけだと
  // 位置がそのまま残るため、頻繁に記録し直される現役のキーが下の削除ループで消されてしまう。
  // 【補足】ループ: map.keys().next().value で先頭（最古）のキーを取り出して削除し、cap 以下になるまで繰り返す。
  map.delete(key);
  map.set(key, value);
  while (map.size > cap) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}
