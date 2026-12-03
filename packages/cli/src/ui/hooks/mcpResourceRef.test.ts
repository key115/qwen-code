/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import { matchMcpServerPrefix, buildMcpResourceRef } from './mcpResourceRef.js';

// 【補足】このファイルの役割: mcpResourceRef.ts のユニットテスト。
// MCP リソースは入力欄で `@<serverName>:<uri>`（例: `@demo:res://welcome`）の形で参照される。
// - matchMcpServerPrefix: 入力文字列の先頭が「設定済みの MCP サーバー名 + ':'」かを判定し、
//   サーバー名と残り（URI 部分）に分ける（@ 補完や atCommandProcessor の解決で使う）。
// - buildMcpResourceRef: 逆に `<serverName>:<uri>` を組み立てる（ResourceDetailStep.tsx の表示で使う）。
// 両者が互いの逆変換になっていること（round-trip）も検証する。

// 【補足】解析側（文字列 → { serverName, rest }）のテスト群。
describe('matchMcpServerPrefix', () => {
  it('matches a configured server name prefix and returns the remainder', () => {
    expect(
      matchMcpServerPrefix('demo:res://welcome', new Set(['demo'])),
    ).toEqual({ serverName: 'demo', rest: 'res://welcome' });
  });

  it('returns null when no configured server prefixes the input', () => {
    expect(matchMcpServerPrefix('other:thing', new Set(['demo']))).toBeNull();
    // A bare path with no ':' never matches.
    // ':' を含まない単なるパスは決して一致しない（通常のファイル参照 @path と区別するため）。
    expect(matchMcpServerPrefix('path/to/file', new Set(['demo']))).toBeNull();
  });

  // 【補足】サーバー名自体に ':' を含められるため、'my' と 'my:server' の両方が候補になりうる。
  // 最長一致を選ばないと 'my' + 'server:res://x' と誤って分割されてしまう。
  it('picks the LONGEST matching server name (handles colons in names)', () => {
    expect(
      matchMcpServerPrefix('my:server:res://x', new Set(['my', 'my:server'])),
    ).toEqual({ serverName: 'my:server', rest: 'res://x' });
  });

  // 【補足】ユーザーが `@demo:` まで打った時点（補完のきっかけ）でも一致させ、URI 部分は空文字で返す。
  it('returns an empty remainder for a bare `server:` trigger', () => {
    expect(matchMcpServerPrefix('demo:', new Set(['demo']))).toEqual({
      serverName: 'demo',
      rest: '',
    });
  });

  it('never matches inherited object keys', () => {
    // `Object.keys({})` is empty, so prototype keys are not iterated.
    // `Object.keys({})` は空なので、プロトタイプ上のキー（__proto__ など）は走査されない。
    // 【補足】設定オブジェクト由来のサーバー名一覧に、継承キーが紛れ込まないことの確認
    // （プロトタイプ汚染的な誤一致の防止）。
    expect(
      matchMcpServerPrefix('__proto__:x', new Set(Object.keys({}))),
    ).toBeNull();
  });
});

// 【補足】生成側（serverName + uri → 文字列）のテスト群。
describe('buildMcpResourceRef', () => {
  it('builds the canonical `<server>:<uri>` reference', () => {
    expect(buildMcpResourceRef('demo', 'file:///docs/spec.md')).toBe(
      'demo:file:///docs/spec.md',
    );
  });

  // 【補足】生成した文字列を解析すると元の (server, uri) に戻ることを、境界的なケースで確認する。
  // `as const` で配列要素をタプル型として固定し、分割代入で server/uri を string として取り出している。
  it('round-trips through matchMcpServerPrefix (it is the inverse)', () => {
    for (const [server, uri] of [
      ['demo', 'file:///docs/spec.md'],
      ['my:server', 'res://x'], // server name containing a colon （コロンを含むサーバー名）
      ['s', ''], // empty uri （空の URI）
      ['srv', 'weird:uri://with:colons'],
    ] as const) {
      const ref = buildMcpResourceRef(server, uri);
      expect(matchMcpServerPrefix(ref, new Set([server]))).toEqual({
        serverName: server,
        rest: uri,
      });
    }
  });
});
