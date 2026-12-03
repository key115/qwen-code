/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: agent-tool-constraints.ts の単体テスト。
// サブエージェント（agent() で起動される子エージェント）を起動するとき、呼び出し側は
//   - disallowedTools: そのサブエージェントには使わせないツール名のリスト
//   - bashCommandClamp: Bash で実行してよいコマンドを 'Bash(git:*)' のような規則で絞り込むリスト
// を指定できる。normalizeAgentToolConstraints はこの入力を検証・正規化し、applyAgentToolConstraints は
// その実行専用のツールレジストリ（ToolRegistry）から該当ツールを取り除く（エージェント定義や Config 自体は変えない）。
// 呼び出し元: packages/harness/core/src/agents/agent-setup.ts。
// 権限を「狭める」ための機能なので、綴り間違いで制限が効かない事故を防ぐために、曖昧な指定は起動拒否（Spawn refused）にする点を重点的に検証している。
import { createEmptyLoadedSettings } from '../test-utils/config.js';
import { describe, expect, it } from 'vitest';
import type { CallableTool } from '@google/genai';
import { Config } from '../config/config.js';
import { MockTool } from '../test-utils/mock-tool.js';
import { ToolRegistry } from './tool-registry.js';
import { DiscoveredMCPTool } from '../mcp/tools/mcp-tool.js';
import {
  applyAgentToolConstraints,
  normalizeAgentToolConstraints,
} from './agent-tool-constraints.js';

// 【補足】テスト用のツールレジストリを作る。通常ツール（Bash / Read / Write / Workflow）と、
// MCP サーバー 'repo_server' のツール 'search'（正式名 mcp__repo_server__search、公開名 RepoSearch）を登録する。
// DiscoveredMCPTool のコンストラクタ引数のうち途中は未使用なので undefined を並べている。
function registry() {
  const config = new Config({
    loadedSettings: createEmptyLoadedSettings(),
    sessionId: 'constraints',
    targetDir: '/tmp',
    cwd: '/tmp',
    model: 'test',
    debugMode: false,
  });
  const pool = new ToolRegistry(config, true);
  for (const name of ['Bash', 'Read', 'Write', 'Workflow'])
    pool.registerTool(new MockTool({ name }));
  pool.registerTool(
    new DiscoveredMCPTool(
      {} as CallableTool,
      'repo_server',
      'search',
      'Search',
      {},
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { exposedName: 'RepoSearch' },
    ),
  );
  return pool;
}
describe('execution-local tool constraints', () => {
  // 【補足】配列でない値・空文字列・前後に空白を含む文字列・文字列以外の要素は、すべて例外で拒否されることを確認する。
  // %j はテスト名に引数を JSON 形式で埋め込む vitest の書式指定子。
  it.each([null, 'Bash', [''], [' Bash'], [1]])(
    'rejects malformed arrays: %j',
    (disallowedTools) => {
      expect(() => normalizeAgentToolConstraints({ disallowedTools })).toThrow(
        'opts.disallowedTools',
      );
    },
  );
  // 【補足】重複除去・ソートが行われ、空配列は「指定なし（undefined）」として扱われることを確認する。
  it('deduplicates, sorts and drops empty option arrays', () => {
    expect(
      normalizeAgentToolConstraints({
        disallowedTools: ['Write', 'Bash', 'Write'],
        bashCommandClamp: [],
      }),
    ).toEqual({
      disallowedTools: ['Bash', 'Write'],
      bashCommandClamp: undefined,
    });
  });
  // 【補足】MCP ツールは、全 MCP（mcp__*）・サーバー単位（mcp__repo_server）・正式名・公開名（エイリアス）の
  // どの書き方で禁止しても取り除かれ、関係ない Bash は残ることを確認する。戻り値の denies には正式名と公開名の両方が入る。
  it.each([
    'mcp__*',
    'mcp__*__*',
    'mcp__repo_server',
    'mcp__repo_server__*',
    'mcp__repo_server__search',
    'RepoSearch',
  ])('removes MCP tools by canonical/server/alias name: %s', (deny) => {
    const tools = registry();
    const denies = applyAgentToolConstraints(tools, {
      disallowedTools: [deny],
    });
    expect(tools.getAllKnownToolNames()).not.toContain('RepoSearch');
    expect(tools.getTool('mcp__repo_server__search')).toBeUndefined();
    expect(denies).toContain('RepoSearch');
    expect(denies).toContain('mcp__repo_server__search');
    expect(tools.getTool('Bash')).toBeDefined();
  });
  // 【補足】大文字小文字の違い・綴りの揺れ・中途半端なワイルドカードは「書き間違い」とみなして起動を拒否することを確認する。
  // 黙って無視すると、禁止したつもりのツールが使えてしまう（安全側に倒すため）。
  it.each([
    'bash',
    'MCP__repo_server',
    'mcp__Repo_server',
    'mcp__repo.server',
    'mcp__repo*',
    'mcp__repo_server__sea*',
    'mcp____search',
  ])('refuses case/spelling and malformed wildcard slips: %s', (deny) => {
    expect(() =>
      applyAgentToolConstraints(registry(), { disallowedTools: [deny] }),
    ).toThrow(/Spawn refused/);
  });
  // 【補足】書式としては正しいが存在しないツール名（未接続の MCP サーバーなど）は、ネイティブ経路と同じくエラーにせず何もしないことを確認する。
  it('keeps syntactically valid unknown denies as no-ops, as on the native path', () => {
    const tools = registry();
    const before = tools.getAllKnownToolNames();
    applyAgentToolConstraints(tools, {
      disallowedTools: ['NoSuchTool', 'mcp__not_connected', 'mcp__*__search'],
    });
    expect(tools.getAllKnownToolNames()).toEqual(before);
  });

  // 【補足】Bash を絞り込む指定があると、遅延読み込み型の MCP 呼び出しツール（mcp_call）は無効化されることを確認する【推測: 実行時に任意の MCP ツールを呼べる抜け道を塞ぐため】。
  // また、遅延読み込み対象の MCP ツール名（第 4 引数）と大文字小文字だけ違う禁止指定は 'check case' エラーになることも確認する。
  it('disables lazy dispatch when all MCP tools are denied and validates lazy names', () => {
    const tools = registry();
    tools.registerTool(new MockTool({ name: 'mcp_call' }));
    applyAgentToolConstraints(tools, { bashCommandClamp: ['Bash(git:*)'] });
    expect(tools.getTool('mcp_call')).toBeUndefined();
    expect(() =>
      applyAgentToolConstraints(
        registry(),
        { disallowedTools: ['mcp__Lazy_server'] },
        [],
        ['mcp__lazy_server__read'],
      ),
    ).toThrow('check case');
  });
  // 【補足】旧名（RunWorkflow → Workflow）のエイリアスや、'Bash(git:*)' のような内容指定付きエントリも解決され、
  // disallowedTools ではツール全体が取り除かれることを確認する。
  it('resolves host legacy aliases and tool-content entries before whole-tool removal', () => {
    const tools = registry();
    applyAgentToolConstraints(tools, {
      disallowedTools: ['RunWorkflow', 'Bash(git:*)'],
    });
    expect(tools.getTool('Workflow')).toBeUndefined();
    expect(tools.getTool('Bash')).toBeUndefined();
    expect(tools.getTool('Read')).toBeDefined();
  });
});
