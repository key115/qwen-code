/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: resource-registry.ts の ResourceRegistry（MCP サーバーが公開したリソースを
// (サーバー名, URI) の組で保持するメモリ上の一覧）の単体テスト。
// 登録・上書き・取得・一覧の並び順・サーバー単位の削除・全消去を確認する。特に「別々のサーバーが同じ URI を
// 公開しても衝突しない」ことが重要（読み取り時は (サーバー名, URI) で問い合わせ先サーバーを決めるため）。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ResourceRegistry } from './resource-registry.js';
import type { DiscoveredMCPResource } from '../tools/mcp-client.js';

// 【補足】デバッグロガーを何もしないモックに置き換え、上書き登録時のログ出力などでテスト出力が汚れないようにする。
vi.mock('../utils/debugLogger.js', () => ({
  createDebugLogger: () => ({
    debug: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

// 【補足】テスト用のリソースを作るヘルパー。name を省略すると URI と同じ値になる（デフォルト引数）。
function makeResource(
  uri: string,
  serverName: string,
  name = uri,
): DiscoveredMCPResource {
  return { uri, name, serverName };
}

describe('ResourceRegistry', () => {
  let registry: ResourceRegistry;

  beforeEach(() => {
    registry = new ResourceRegistry();
  });

  describe('registerResource', () => {
    it('should register a resource addressable by (serverName, uri)', () => {
      const resource = makeResource('file:///a.txt', 'server-a');
      registry.registerResource(resource);

      expect(registry.getResource('server-a', 'file:///a.txt')).toBe(resource);
    });

    // 【補足】同じ URI を 2 つのサーバーが公開しても、それぞれ別エントリとして保持されること。
    // 名前だけをキーにすると後から登録した方で上書きされ、別サーバーのリソースを読みに行ってしまう。
    it('should NOT collide when two servers advertise the same uri', () => {
      const a = makeResource('file:///shared.txt', 'server-a');
      const b = makeResource('file:///shared.txt', 'server-b');

      registry.registerResource(a);
      registry.registerResource(b);

      expect(registry.getResource('server-a', 'file:///shared.txt')).toBe(a);
      expect(registry.getResource('server-b', 'file:///shared.txt')).toBe(b);
      expect(registry.getAllResources()).toHaveLength(2);
    });

    // 【補足】同じサーバー・同じ URI を再登録（再探索）すると、新しい定義で上書きされ件数は増えないこと。
    // サーバー側でリソースの名前や説明が変わったときに最新の情報を反映するため。
    it('should overwrite on re-registration of the same (serverName, uri)', () => {
      const first = makeResource('file:///a.txt', 'server-a', 'old');
      const second = makeResource('file:///a.txt', 'server-a', 'new');

      registry.registerResource(first);
      registry.registerResource(second);

      expect(registry.getResource('server-a', 'file:///a.txt')?.name).toBe(
        'new',
      );
      expect(registry.getAllResources()).toHaveLength(1);
    });
  });

  describe('getAllResources', () => {
    it('should return empty array when none registered', () => {
      expect(registry.getAllResources()).toEqual([]);
    });

    // 【補足】登録順に関係なく「サーバー名 → URI」の順で並ぶこと。UI での一覧表示などで順序が安定するようにするため。
    it('should return all resources sorted by server then uri', () => {
      registry.registerResource(makeResource('file:///z.txt', 'server-b'));
      registry.registerResource(makeResource('file:///a.txt', 'server-b'));
      registry.registerResource(makeResource('file:///m.txt', 'server-a'));

      const all = registry.getAllResources();
      expect(all.map((r) => `${r.serverName}:${r.uri}`)).toEqual([
        'server-a:file:///m.txt',
        'server-b:file:///a.txt',
        'server-b:file:///z.txt',
      ]);
    });
  });

  describe('getResource', () => {
    it('should return undefined for an unknown resource', () => {
      expect(
        registry.getResource('server-a', 'file:///nope.txt'),
      ).toBeUndefined();
    });
  });

  describe('getResourcesByServer', () => {
    // 【補足】指定サーバーのリソースだけを URI 順で返し、他サーバーのもの（server-b）は含まないこと。
    it('should return resources from a specific server, sorted by uri', () => {
      registry.registerResource(makeResource('file:///z.txt', 'server-a'));
      registry.registerResource(makeResource('file:///a.txt', 'server-a'));
      registry.registerResource(makeResource('file:///c.txt', 'server-b'));

      const serverA = registry.getResourcesByServer('server-a');
      expect(serverA.map((r) => r.uri)).toEqual([
        'file:///a.txt',
        'file:///z.txt',
      ]);
    });

    it('should return empty array for an unknown server', () => {
      expect(registry.getResourcesByServer('unknown')).toEqual([]);
    });
  });

  describe('clear', () => {
    it('should remove all resources', () => {
      registry.registerResource(makeResource('file:///a.txt', 'server-a'));
      registry.registerResource(makeResource('file:///b.txt', 'server-b'));

      registry.clear();

      expect(registry.getAllResources()).toEqual([]);
    });
  });

  describe('removeResourcesByServer', () => {
    // 【補足】MCP サーバーの切断・再探索時に、そのサーバー由来のリソースだけを消し、他サーバーのものは残すこと。
    it('should remove only resources from the specified server', () => {
      registry.registerResource(makeResource('file:///a.txt', 'server-a'));
      registry.registerResource(makeResource('file:///b.txt', 'server-a'));
      registry.registerResource(makeResource('file:///c.txt', 'server-b'));

      registry.removeResourcesByServer('server-a');

      const remaining = registry.getAllResources();
      expect(remaining).toHaveLength(1);
      expect(remaining[0].uri).toBe('file:///c.txt');
    });

    it('should do nothing for an unknown server', () => {
      registry.registerResource(makeResource('file:///a.txt', 'server-a'));

      registry.removeResourcesByServer('unknown');

      expect(registry.getAllResources()).toHaveLength(1);
    });
  });
});
