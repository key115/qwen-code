/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { loadProjectMcpServers, PROJECT_MCP_FILENAME } from './mcpJson.js';

// 【補足】このファイルの役割: mcpJson.ts の loadProjectMcpServers() の単体テスト。
// この関数はプロジェクト直下の .mcp.json（Claude Code 由来の慣例ファイル）から MCP サーバー定義を
// 読み込み、scope: 'project' を付けて返す。呼び出し元は mcpServers.ts と managed-compatibility.ts。
// 実際の一時ディレクトリに .mcp.json を書き、正常系・異常系（壊れた JSON、BOM、不正なエントリ等）で
// 例外を投げずに servers / errors / path を返すことを確認する。
describe('loadProjectMcpServers', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpjson-'));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const write = (content: string) =>
    fs.writeFileSync(path.join(dir, PROJECT_MCP_FILENAME), content);

  it('returns empty (no error) when .mcp.json is absent', () => {
    const result = loadProjectMcpServers(dir);
    expect(result.servers).toEqual({});
    expect(result.path).toBeUndefined();
    expect(result.errors).toEqual([]);
  });

  // 【補足】ファイルが無いときに返す空の結果が毎回新しいオブジェクトであることを確認する。
  // 共有の定数を返していると、呼び出し元が書き換えた内容が次回の結果に漏れてしまうため。
  it('returns a fresh empty result when .mcp.json is absent', () => {
    const first = loadProjectMcpServers(dir);
    first.servers['stale'] = { command: 'node' };
    first.errors.push('stale error');

    const second = loadProjectMcpServers(dir);
    expect(second.servers).toEqual({});
    expect(second.errors).toEqual([]);
    expect(second).not.toBe(first);
  });

  it('loads servers and tags each with scope: project', () => {
    write(
      JSON.stringify({
        mcpServers: {
          slack: { command: 'node', args: ['slack.js'] },
          remote: { httpUrl: 'https://example.test/mcp' },
        },
      }),
    );
    const { servers, errors } = loadProjectMcpServers(dir);
    expect(errors).toEqual([]);
    expect(servers['slack']).toMatchObject({
      command: 'node',
      args: ['slack.js'],
      scope: 'project',
    });
    expect(servers['remote']).toMatchObject({
      httpUrl: 'https://example.test/mcp',
      scope: 'project',
    });
  });

  // 【補足】Claude 形式の { type: 'http' | 'sse' | 'stdio', url } を Qwen Code の形式に変換する。
  // http → httpUrl、sse → url、stdio → command/args のみ（type フィールドは取り除かれる）。
  it('normalizes Claude-style type-based transports (.mcp.json is a Claude convention)', () => {
    write(
      JSON.stringify({
        mcpServers: {
          httpServer: { type: 'http', url: 'https://example.test/mcp' },
          sseServer: { type: 'sse', url: 'https://example.test/sse' },
          stdioServer: { type: 'stdio', command: 'node', args: ['s.js'] },
        },
      }),
    );
    const { servers, errors } = loadProjectMcpServers(dir);
    expect(errors).toEqual([]);

    expect(servers['httpServer']).toEqual({
      httpUrl: 'https://example.test/mcp',
      scope: 'project',
    });
    expect(servers['sseServer']).toEqual({
      url: 'https://example.test/sse',
      scope: 'project',
    });
    expect(servers['stdioServer']).toEqual({
      command: 'node',
      args: ['s.js'],
      scope: 'project',
    });
  });

  // 【補足】ファイル内で scope: 'system' と書かれていても project に上書きする。
  // リポジトリに置かれたファイルが権限の高いスコープを名乗れないようにするため（セキュリティ上の理由）。
  it('forces .mcp.json server scope to project', () => {
    write(
      JSON.stringify({
        mcpServers: {
          local: { command: 'node', scope: 'system' },
        },
      }),
    );
    const { servers, errors } = loadProjectMcpServers(dir);
    expect(errors).toEqual([]);
    expect(servers['local']).toMatchObject({
      command: 'node',
      scope: 'project',
    });
  });

  // 【補足】__proto__ という名前は普通のオブジェクトに代入するとプロトタイプの書き換えになり、
  // キーとして見えなくなる。それでもサーバー名として列挙され、承認チェックをすり抜けないことを確認する。
  it('keeps __proto__ server names visible to approval checks', () => {
    write('{"mcpServers":{"__proto__":{"command":"node"}}}');
    const { servers, errors } = loadProjectMcpServers(dir);
    expect(errors).toEqual([]);
    expect(Object.keys(servers)).toEqual(['__proto__']);
    expect(servers['__proto__']).toMatchObject({
      command: 'node',
      scope: 'project',
    });
  });

  // 【補足】下のテンプレートリテラル内の `// a project server` はコードのコメントではなく、
  // .mcp.json に書き込む文字列の一部（JSON 内コメントの許容を試すためのデータ）。
  it('tolerates JSON comments (strip-json-comments)', () => {
    write(`{
      // a project server
      "mcpServers": { "a": { "command": "x" } }
    }`);
    const { servers, errors } = loadProjectMcpServers(dir);
    expect(errors).toEqual([]);
    expect(servers['a']).toMatchObject({ command: 'x', scope: 'project' });
  });

  // 【補足】BOM（Byte Order Mark, \uFEFF）は Windows のエディタがファイル先頭に付けることがある。
  // 付いていても JSON として読めることを、通常モードと strict モードの両方で確認する。
  it('tolerates a UTF-8 BOM written by editors on Windows', () => {
    write('\uFEFF' + JSON.stringify({ mcpServers: { a: { command: 'x' } } }));
    const { servers, errors } = loadProjectMcpServers(dir);
    expect(errors).toEqual([]);
    expect(servers['a']).toMatchObject({ command: 'x', scope: 'project' });
  });

  it('tolerates a UTF-8 BOM in strict mode', () => {
    write('\uFEFF' + JSON.stringify({ mcpServers: { a: { command: 'x' } } }));
    const { servers, errors } = loadProjectMcpServers(dir, { strict: true });
    expect(errors).toEqual([]);
    expect(servers['a']).toMatchObject({ command: 'x', scope: 'project' });
  });

  // 【補足】以下は異常系。いずれも例外を投げず、errors に理由を入れて返す（起動を止めないため）。
  it('reports malformed JSON without throwing, and loads nothing', () => {
    write('{ not valid json');
    const result = loadProjectMcpServers(dir);
    expect(result.servers).toEqual({});
    expect(result.path).toContain(PROJECT_MCP_FILENAME);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain('Failed to parse');
  });

  it('reports a missing mcpServers object', () => {
    write(JSON.stringify({ somethingElse: true }));
    const result = loadProjectMcpServers(dir);
    expect(result.servers).toEqual({});
    expect(result.errors[0]).toContain('no "mcpServers" object');
  });

  it('rejects an array mcpServers value', () => {
    write(JSON.stringify({ mcpServers: [{ command: 'node' }] }));
    const result = loadProjectMcpServers(dir);
    expect(result.servers).toEqual({});
    expect(result.errors[0]).toContain('no "mcpServers" object');
  });

  // 【補足】一部のエントリが不正でも全体を捨てず、正しいものだけを読み込み、不正な件数分のエラーを返す。
  it('skips non-object server entries but keeps the valid ones', () => {
    write(
      JSON.stringify({
        mcpServers: {
          good: { command: 'ok' },
          bad: 'not-an-object',
          alsoBad: [1, 2, 3],
        },
      }),
    );
    const { servers, errors } = loadProjectMcpServers(dir);
    expect(Object.keys(servers)).toEqual(['good']);
    expect(servers['good']).toMatchObject({ command: 'ok', scope: 'project' });
    expect(errors).toHaveLength(2);
  });
});
