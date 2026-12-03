/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  normalizeMcpRuleName,
  normalizeMcpSegment,
  parseMcpToolName,
} from './mcp-names.js';

// 【補足】このファイルの役割: mcp-names.ts の MCP ツール名正規化関数のテスト。
// MCP ツールは LLM に `mcp__<サーバー名>__<ツール名>` という名前で公開されるが、LLM の API は
// ツール名に ASCII 英数字・`_`・`-` しか使えない。そこで中国語などの非 ASCII 名は
// `u_<SHA-256 ハッシュ先頭 12 桁>` という別名（alias）に変換される。
// このテストは主に次を保証する:
//   1. 別名が一意で、同じ入力なら常に同じ値になる（権限設定の保存に使われるため）
//   2. 既存の ASCII 名の正規化結果が変わらない（後方互換）
//   3. 権限ルール（`mcp__server__*` 等のワイルドカード）にも同じ変換が適用される

describe('Unicode MCP identities', () => {
  // 【補足】非 ASCII 部分を取り除くと同じ ASCII スラッグ（例: "_query"）になる名前同士でも、
  // ハッシュで区別されて衝突しないことを確認する。期待値をハードコードしているのは、
  // ハッシュ方式が変わると保存済みの権限設定が無効になってしまうのを検出するため。
  it('keeps different Chinese tools distinct even with the same ASCII slug', () => {
    const names = [
      '文档格式转换_查询',
      '文档格式转换_提交',
      '查询_query',
      '提交_query',
    ];
    const aliases = names.map(normalizeMcpSegment);
    // Persisted permissions rely on these IDs remaining stable across releases.
    // 永続化された権限設定は、これらの ID がリリースをまたいで変わらないことを前提にしている。
    expect(aliases.slice(0, 2)).toEqual(['u_611aec98eddc', 'u_6512fe996f7f']);
    expect(new Set(aliases).size).toBe(names.length);
    for (const alias of aliases) {
      // 【補足】各別名が (1) LLM が受け付ける文字だけで構成され、(2) 再正規化しても変わらず（冪等）、
      // (3) `mcp__server__<別名>` から元のサーバー名・ツール名に正しく分解できることを確認。
      expect(alias).toMatch(/^[A-Za-z0-9-]+(?:_[A-Za-z0-9-]+)*$/);
      expect(normalizeMcpSegment(alias)).toBe(alias);
      expect(parseMcpToolName(`mcp__server__${alias}`)).toEqual({
        serverName: 'server',
        toolName: alias,
      });
    }
  });

  // 【補足】別名が「検出順」や「モジュールの読み込み直し」に依存しない（内部カウンタ等を使っていない）ことを確認。
  // vi.resetModules() でモジュールキャッシュを捨て、動的 import で新しいインスタンスを得て、
  // 逆順に変換しても同じ結果になるかを見る。'é'（合成済み）と 'e\u0301'（結合文字）も別名が区別されることを含む。
  it('is stable across discovery order and fresh module instances', async () => {
    const names = ['查询', '提交', '服务端', '工具😀', 'é', 'e\u0301'];
    const aliases = names.map(normalizeMcpSegment);
    vi.resetModules();
    const fresh = await import('./mcp-names.js');
    expect(
      [...names].reverse().map(fresh.normalizeMcpSegment).reverse(),
    ).toEqual(aliases);
    expect(new Set(aliases).size).toBe(names.length);
  });

  // 【補足】it.each は表形式のパラメータ化テスト（JUnit の @ParameterizedTest に相当）。
  // ASCII 名については従来どおりの正規化（連続 `_` の圧縮、前後の `_` 除去、空白→`_`、記号除去）を維持することを確認。
  it.each([
    ['read_file', 'read_file'],
    ['my-server', 'my-server'],
    ['_my__tool_', 'my_tool'],
    ['tool with spaces', 'tool_with_spaces'],
    ['', ''],
    ['!@#', ''],
  ])('preserves existing ASCII normalization: %s', (name, expected) => {
    expect(normalizeMcpSegment(name)).toBe(expected);
  });

  // 【補足】ユーザーが設定ファイルに書いた権限ルール（中国語名や `*` ワイルドカードを含む）も、
  // ツール名と同じ別名に変換されることを確認。これがずれると、許可したはずのツールが許可されない。
  // MCP 以外のツール名（'Read'）はそのまま返る。
  it('normalizes exact Chinese rules and server wildcards with the same IDs', () => {
    const server = normalizeMcpSegment('转换服务');
    const tool = normalizeMcpSegment('文档格式转换_查询');
    expect(normalizeMcpRuleName('mcp__转换服务__文档格式转换_查询')).toBe(
      `mcp__${server}__${tool}`,
    );
    expect(normalizeMcpRuleName('mcp__转换服务__*')).toBe(`mcp__${server}__*`);
    expect(normalizeMcpRuleName('mcp__转换服务')).toBe(`mcp__${server}`);
    expect(normalizeMcpRuleName('mcp__*__文档格式转换_查询')).toBe(
      `mcp__*__${tool}`,
    );
    expect(normalizeMcpRuleName('mcp__*')).toBe('mcp__*');
    expect(normalizeMcpRuleName('mcp__srv__文档__查询')).toBe(
      `mcp__srv__${normalizeMcpSegment('文档__查询')}`,
    );
    expect(normalizeMcpRuleName('Read')).toBe('Read');
  });
});
