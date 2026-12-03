/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { Config } from '../../config/config.js';
import type { ModelToolUseBlock } from '../../provider/event/modelCompleteEvent.js';
import { captureMcpToolIdentity } from './mcp-tool-history.js';
import { buildMcpToolName, type McpInfo } from './mcp-tool.js';
import { sanitizeToolName } from '../../utils/tool-name-utils.js';

// 【補足】このファイルの役割: mcp-tool-history.ts の captureMcpToolIdentity() のテスト。
// この関数は、LLM が出したツール呼び出しブロック（tool_use）から「どの MCP サーバーのどのツールか」
// という元の名前（McpInfo）を取り出して会話履歴用に控える。非 ASCII のツール名は LLM 向けに
// ハッシュ化された別名（u_xxxx）になっており、MCP 接続が切れた後は元の名前を復元できないため。
// 呼び出し元: event-bus/llm/inference-round.ts, result-assembly.ts。
// 共通して確認していること:
//   - 戻り値は元の名前（コピー）で、ブロック自体には mcpInfo を書き込まない（LLM に送るデータを汚さない）
//   - 後からツール定義が変わっても、控えた値は変わらない

describe('MCP original names in history', () => {
  // 【補足】通常（eager、起動時にすべて検出済み）の MCP ツールのケース。サーバー名・ツール名の一方または両方が
  // 中国語の場合や、長いサーバー名で sanitizeToolName() により名前が切り詰められる場合でも、
  // レジストリを正規名で引いて元の識別情報を取り出せることを確認する。
  // 最後に元の mcpInfo を書き換えても結果が変わらないことで、コピーが返されていることを確認している。
  it.each([
    ['chinese-demo', '文档格式转换_查询'],
    ['转换服务', 'status'],
    ['转换服务', '文档格式转换_status'],
    ['long-server-'.repeat(8), '文档格式转换_查询'],
  ])(
    'captures the original eager identity for %s/%s without changing dispatch',
    (serverName, toolName) => {
      const mcpInfo = { serverName, toolName };
      const qualifiedName = buildMcpToolName(serverName, toolName);
      const name = sanitizeToolName(qualifiedName);
      const getTool = vi.fn(() => ({ mcpInfo }));
      const config = {
        getToolRegistry: () => ({ getTool }),
      } as unknown as Config;
      const block: ModelToolUseBlock = {
        type: 'tool_use',
        id: 'call',
        name,
        input: { id: 'demo-001' },
      };
      const result = captureMcpToolIdentity(block, config);
      expect(result).toEqual(mcpInfo);
      expect(getTool).toHaveBeenCalledWith(qualifiedName);
      expect(block).not.toHaveProperty('mcpInfo');
      mcpInfo.toolName = 'changed after discovery';
      expect(result).toEqual({ serverName, toolName });
    },
  );

  // 【補足】遅延読み込み（lazy）の MCP ツールは、LLM からは汎用の 'mcp_call' ツール経由で
  // input.toolName にツール名を指定して呼ばれる。その場合は MCP クライアントマネージャーの
  // 遅延検出済みツール一覧から元の名前を引くことを確認する。
  it('captures lazy names from discovery before invocation or approval', () => {
    const mcpInfo = { serverName: '转换服务', toolName: '文档格式转换_提交' };
    const toolName = buildMcpToolName(mcpInfo.serverName, mcpInfo.toolName);
    const lookup = vi.fn(() => mcpInfo);
    const config = {
      getMcpClientManager: () => ({
        getLazyDiscoveredMcpToolByQualifiedName: lookup,
      }),
    } as unknown as Config;
    const block: ModelToolUseBlock = {
      type: 'tool_use',
      id: 'call',
      name: 'mcp_call',
      input: { toolName, arguments: { id: 'demo-001' } },
    };
    expect(captureMcpToolIdentity(block, config)).toEqual(mcpInfo);
    expect(block).not.toHaveProperty('mcpInfo');
    expect(lookup).toHaveBeenCalledWith(toolName);
  });

  // 【補足】別名（exposedName、例: 'DocQuery'）で公開された MCP ツールも、レジストリ経由で元の名前を取り出せる。
  it('resolves exposed MCP names through the registry', () => {
    const mcpInfo = { serverName: '转换服务', toolName: '文档格式转换_查询' };
    const getTool = vi.fn((name: string) =>
      name === 'DocQuery' ? { mcpInfo } : undefined,
    );
    const config = {
      getToolRegistry: () => ({ getTool }),
    } as unknown as Config;
    const block: ModelToolUseBlock = {
      type: 'tool_use',
      id: 'exposed-call',
      name: 'DocQuery',
      input: { id: 'demo-001' },
    };
    expect(captureMcpToolIdentity(block, config)).toEqual(mcpInfo);
    expect(block).not.toHaveProperty('mcpInfo');
    expect(getTool).toHaveBeenCalledWith('DocQuery');
  });

  // 【補足】capturedIdentities（ツール呼び出し ID → 識別情報のキャッシュ）を渡した場合の動作:
  //   1. 一度控えた呼び出し ID は、後でツール定義が変わっても最初の値を返す（レジストリは 1 回しか引かない）
  //   2. config が無くてもキャッシュから返せる
  //   3. 別の呼び出し ID は最新の定義で新たに控える
  //   4. 新しいキャッシュ（新しいモデルリクエスト）なら同じ ID でも以前の値は引き継がない
  it('retains each captured call identity when discovery changes', () => {
    const mcpInfo = { serverName: '转换服务', toolName: '文档格式转换_查询' };
    const initialIdentity = { ...mcpInfo };
    const getTool = vi.fn(() => ({ mcpInfo }));
    const config = {
      getToolRegistry: () => ({ getTool }),
    } as unknown as Config;
    const capturedIdentities = new Map<string, McpInfo>();
    const block: ModelToolUseBlock = {
      type: 'tool_use',
      id: 'first-call',
      name: 'DocQuery',
      input: { id: 'demo-001' },
    };
    captureMcpToolIdentity(block, config, capturedIdentities);
    mcpInfo.toolName = '替换后的工具';
    expect(
      captureMcpToolIdentity(block, config, capturedIdentities),
    ).toEqual(initialIdentity);
    expect(captureMcpToolIdentity(block, undefined, capturedIdentities)).toEqual(
      initialIdentity,
    );
    expect(getTool).toHaveBeenCalledTimes(1);

    const nextCall = { ...block, id: 'second-call' };
    expect(
      captureMcpToolIdentity(nextCall, config, capturedIdentities),
    ).toEqual(mcpInfo);
    // A new model request can reuse an ID without inheriting the previous snapshot.
    // 新しいモデルリクエストは、以前のスナップショットを引き継がずに同じ ID を再利用できる。
    expect(
      captureMcpToolIdentity(block, config, new Map()),
    ).toEqual(mcpInfo);
    expect(block).not.toHaveProperty('mcpInfo');
  });

  // 【補足】記録不要なケースでは undefined を返すことを確認:
  // ASCII 名の MCP ツール（名前から復元できる）、レジストリに無いツール、
  // 対象ツール名を持たない mcp_call、組み込みツール（Read）。
  it('keeps unknown, ASCII and built-in calls unchanged', () => {
    const getTool = vi.fn((name: string) =>
      name === 'mcp__demo__query'
        ? { mcpInfo: { serverName: 'demo', toolName: 'query' } }
        : undefined,
    );
    const config = {
      getToolRegistry: () => ({ getTool }),
    } as unknown as Config;
    for (const name of [
      'mcp__demo__query',
      'mcp__demo__u_unknown',
      'mcp_call',
      'Read',
    ]) {
      const block: ModelToolUseBlock = {
        type: 'tool_use',
        id: 'call',
        name,
        input: {},
      };
      expect(captureMcpToolIdentity(block, config)).toBeUndefined();
      expect(block).not.toHaveProperty('mcpInfo');
    }
  });
});
