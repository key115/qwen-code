/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { setBoundedMapEntry } from './bounded-map.js';

// 【補足】このファイルの役割: utils/bounded-map.ts の setBoundedMapEntry() の単体テスト。
// この関数は Map に「最大件数（第 4 引数）」を設け、超えたら最も古く使われたエントリを
// 削除する簡易 LRU（Least Recently Used）キャッシュとして振る舞う。
// JavaScript の Map は Java の LinkedHashMap と同様に挿入順を保持するので、
// 「先頭 = 最も古い」として削除し、再設定したキーは一度消して末尾に入れ直す実装を前提にしている。
// キャッシュが際限なく膨らんでブラウザのメモリを圧迫しないようにするためのもの。

describe('setBoundedMapEntry', () => {
  it('inserts under the cap without evicting', () => {
    const map = new Map<string, number>();
    setBoundedMapEntry(map, 'a', 1, 2);
    setBoundedMapEntry(map, 'b', 2, 2);
    expect([...map.keys()]).toEqual(['a', 'b']);
  });

  it('evicts the least-recently-used entry past the cap', () => {
    const map = new Map<string, number>();
    setBoundedMapEntry(map, 'a', 1, 2);
    setBoundedMapEntry(map, 'b', 2, 2);
    setBoundedMapEntry(map, 'c', 3, 2);
    expect([...map.keys()]).toEqual(['b', 'c']);
  });

  it('moves a re-set key to the newest position before evicting', () => {
    const map = new Map<string, number>();
    setBoundedMapEntry(map, 'a', 1, 2);
    setBoundedMapEntry(map, 'b', 2, 2);
    setBoundedMapEntry(map, 'a', 10, 2);
    setBoundedMapEntry(map, 'c', 3, 2);
    expect(map.get('a')).toBe(10);
    expect(map.has('b')).toBe(false);
    expect([...map.keys()]).toEqual(['a', 'c']);
  });

  // 【補足】空文字キー '' は falsy（偽とみなされる値）なので、`if (!oldestKey) break` のような
  // 書き方をすると削除されずに残ってしまう。その回帰（regression）を防ぐテスト。
  it('evicts an empty-string key rather than stopping at it', () => {
    const map = new Map<string, number>();
    setBoundedMapEntry(map, '', 0, 1);
    setBoundedMapEntry(map, 'a', 1, 1);
    expect(map.has('')).toBe(false);
    expect(map.get('a')).toBe(1);
  });
});
