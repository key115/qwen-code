/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: configHash.ts の hashMcpServerConfig() を検証するテスト。
// このハッシュはプロジェクト単位の .mcp.json の MCP サーバーについて、ユーザーの承認を「確認した設定そのもの」に
// 紐付けるために使われる（packages/cli/src/config/mcpApprovals.ts で保存済みハッシュと比較）。
// そのため「挙動に関わる変更ではハッシュが変わり、無関係な違い（キー順・出所メタデータ）では変わらない」ことが重要。
import { describe, it, expect } from 'vitest';
import type { MCPServerConfig } from '../config/config.js';
import { hashMcpServerConfig } from './configHash.js';

describe('hashMcpServerConfig', () => {
  // 【補足】短縮せず 64 桁の SHA-256 16 進文字列を返すこと（承認の紐付けはセキュリティ上重要なため全桁を使う）。
  it('returns a stable full sha256 hex digest', () => {
    const hash = hashMcpServerConfig({ command: 'node', args: ['server.js'] });
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
  });

  // 【補足】同じ内容なら別オブジェクト（スプレッド構文 `{ ...config }` で浅いコピー）でも同じハッシュになること。
  it('is deterministic for identical configs', () => {
    const config: MCPServerConfig = {
      command: 'node',
      args: ['server.js'],
      env: { TOKEN: 'abc' },
    };
    expect(hashMcpServerConfig(config)).toBe(
      hashMcpServerConfig({ ...config }),
    );
  });

  // 【補足】最上位・入れ子どちらでもキーの並び順に依存しない（キーを再帰的にソートしてから JSON 化しているため）。
  it('is independent of object key order (top level and nested)', () => {
    const a = hashMcpServerConfig({
      command: 'node',
      env: { A: '1', B: '2' },
      headers: { X: 'x', Y: 'y' },
    });
    const b = hashMcpServerConfig({
      headers: { Y: 'y', X: 'x' },
      env: { B: '2', A: '1' },
      command: 'node',
    });
    expect(a).toBe(b);
  });

  // 【補足】プロパティが無い場合と `undefined` を明示した場合を同一視する（JSON.stringify は undefined を出力しない）。
  it('treats an absent field and an explicit-undefined field the same', () => {
    const a = hashMcpServerConfig({ command: 'node' });
    const b = hashMcpServerConfig({ command: 'node', url: undefined });
    expect(a).toBe(b);
  });

  // 【補足】出所（scope・extensionName）や表示用（description）のフィールドはハッシュから除外される。
  // これらを編集しても承認済みサーバーが pending に戻らないようにするため。
  describe('provenance / cosmetic fields are excluded', () => {
    const base: MCPServerConfig = { command: 'node', args: ['server.js'] };

    // 【補足】`as const` で配列要素をリテラル型（'scope' | ...）として扱わせ、計算プロパティ `[field]` の型を絞る。
    it.each(['scope', 'extensionName', 'description'] as const)(
      'ignores changes to %s',
      (field) => {
        const withField = hashMcpServerConfig({
          ...base,
          [field]: 'something',
        } as MCPServerConfig);
        expect(withField).toBe(hashMcpServerConfig(base));
      },
    );

    // 【補足】除外は最上位のみ。env の中にユーザーが description というキーを置いた場合はハッシュに含まれる。
    it('still hashes a nested user key named "description" inside env', () => {
      const a = hashMcpServerConfig({
        command: 'node',
        env: { description: 'one' },
      });
      const b = hashMcpServerConfig({
        command: 'node',
        env: { description: 'two' },
      });
      expect(a).not.toBe(b);
    });
  });

  // 【補足】サーバーの実行内容・接続先・信頼設定などに影響する変更は、必ずハッシュを変える（=再承認が必要になる）ことを確認する。
  // command / args（値と順序）/ env / trust / versionNegotiation / url / headers の各項目を個別に検証する。
  describe('behavioral changes change the hash', () => {
    const base: MCPServerConfig = {
      command: 'node',
      args: ['server.js'],
      env: { TOKEN: 'abc' },
    };
    const baseHash = hashMcpServerConfig(base);

    it('command', () => {
      expect(hashMcpServerConfig({ ...base, command: 'python' })).not.toBe(
        baseHash,
      );
    });

    it('args value', () => {
      expect(hashMcpServerConfig({ ...base, args: ['other.js'] })).not.toBe(
        baseHash,
      );
    });

    // 【補足】配列はソートしない。引数の順序はコマンドの挙動を変えるため、順序違いは別ハッシュになる。
    it('args order (order is behavioral)', () => {
      const x = hashMcpServerConfig({ command: 'node', args: ['a', 'b'] });
      const y = hashMcpServerConfig({ command: 'node', args: ['b', 'a'] });
      expect(x).not.toBe(y);
    });

    it('env value', () => {
      expect(hashMcpServerConfig({ ...base, env: { TOKEN: 'xyz' } })).not.toBe(
        baseHash,
      );
    });

    it('trust flag', () => {
      expect(hashMcpServerConfig({ ...base, trust: true })).not.toBe(baseHash);
    });

    it('version negotiation policy', () => {
      expect(
        hashMcpServerConfig({
          ...base,
          versionNegotiation: 'auto',
        }),
      ).not.toBe(baseHash);
    });

    it('remote url', () => {
      expect(hashMcpServerConfig({ url: 'https://a.example' })).not.toBe(
        hashMcpServerConfig({ url: 'https://b.example' }),
      );
    });

    it('headers', () => {
      expect(
        hashMcpServerConfig({
          httpUrl: 'https://a.example',
          headers: { Authorization: 'one' },
        }),
      ).not.toBe(
        hashMcpServerConfig({
          httpUrl: 'https://a.example',
          headers: { Authorization: 'two' },
        }),
      );
    });
  });
});
