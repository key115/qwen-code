/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: src/agents/runtime/workflow-agent-tools.ts の単体テスト。
// ワークフロースクリプト（JavaScript で複数のサブエージェントを組み合わせて実行する仕組み）の中で
// `agent({ tools: [...] })` のようにサブエージェントに渡すツールを絞り込む（narrowing）処理を検証する。
// 本体の利用元: src/agents/runtime/workflow-orchestrator.ts、src/agents/runtime/workflow-sandbox.ts。
// 重要な性質: 許可リスト（allowlist）は正確なツール名でのみ指定でき、ワイルドカードは受け付けない。
// また、ワークフロー全体で禁止される最低限のツール群（floor）や deny 指定は、許可リストで指定しても復活しない。
import { describe, expect, it } from 'vitest';
import {
  canonicalAgentToolName,
  describeAgentToolAllowEntryProblem,
  listAgentToolNames,
  narrowAgentTools,
} from './workflow-agent-tools.js';

// 【補足】表示名（'Shell'）を内部のツール名（'run_shell_command'）に正規化し、それ以外の名前はそのまま返すことを確認する。
describe('canonicalAgentToolName', () => {
  it('maps a built-in display name to its tool name and keeps any other name', () => {
    expect(canonicalAgentToolName('Shell')).toBe('run_shell_command');
    expect(canonicalAgentToolName('read_file')).toBe('read_file');
    expect(canonicalAgentToolName('mcp__warehouse__query')).toBe(
      'mcp__warehouse__query',
    );
    expect(canonicalAgentToolName('Bash')).toBe('Bash');
  });
});

describe('describeAgentToolAllowEntryProblem', () => {
  // The declaration filter looks allowlist entries up by exact name, so every
  // pattern would name nothing an agent could be given.
  //
  // 日本語
  // ツールの宣言を絞る処理では許可リストの項目を正確な名前で検索するため、
  // パターンを指定しても許可できるツールはありません。
  it.each([
    ['the everything wildcard', '*'],
    ['an MCP server wildcard', 'mcp__warehouse__*'],
    ['a tool-name prefix wildcard', 'mcp__warehouse__read_*'],
  ])('refuses %s as a pattern', (_label, name) => {
    expect(describeAgentToolAllowEntryProblem(name)).toMatch(
      /is a pattern, and the allowlist takes exact tool names/,
    );
  });

  // 【補足】'mcp__<サーバー名>' だけの指定（サーバー丸ごと）は、個別のツール名ではないので拒否する。
  it('refuses a whole MCP server', () => {
    expect(describeAgentToolAllowEntryProblem('mcp__warehouse')).toMatch(
      /names a whole MCP server/,
    );
  });

  // In code mode exec is how the agent calls every other tool.
  //
  // 日本語
  // コードモードでは、エージェントは exec を通じてほかのすべてのツールを呼びます。
  it.each([['exec'], ['Exec']])('refuses %s by either spelling', (name) => {
    expect(describeAgentToolAllowEntryProblem(name)).toMatch(
      /is the code-mode surface, not a tool to allow/,
    );
  });

  it.each([
    ['run_shell_command'],
    ['ReadFile'],
    ['mcp__warehouse__query'],
    ['Bash'],
  ])('accepts %s as a name (whether it exists is judged elsewhere)', (name) => {
    expect(describeAgentToolAllowEntryProblem(name)).toBeNull();
  });
});

// 【補足】エラーメッセージ用にツール名を引用符付きで列挙し、10 件を超えたら「and N more」に省略することを確認する。
describe('listAgentToolNames', () => {
  it('quotes names and caps a long list', () => {
    expect(listAgentToolNames(['a', 'b'])).toBe('"a", "b"');
    const many = Array.from({ length: 13 }, (_, i) => `t${i}`);
    const listed = listAgentToolNames(many);
    expect(listed).toContain('"t9"');
    expect(listed).not.toContain('"t10"');
    expect(listed).toMatch(/ and 3 more$/);
  });
});

// 【補足】要求されたツール一覧（requested: 書かれたままの名前、requestedNames: 解決済みの名前）を、
// エージェント種別の許可リスト（agentTypeTools）と禁止リスト（denies）で絞り込む関数の検証。
// floor は、ワークフロー内のサブエージェントには常に禁止されるツール（入れ子のエージェント起動、
// ユーザーへの質問、メッセージ送信）を表すテスト用の値。
// エラーメッセージには、ユーザーが書いたままの名前（'Shell' など）を使うことも確認している。
describe('narrowAgentTools', () => {
  const floor = ['agent', 'ask_user_question', 'send_message'];

  it('keeps the requested tools when the agent type inherits every tool', () => {
    expect(
      narrowAgentTools({
        requested: ['Shell', 'read_file'],
        requestedNames: ['run_shell_command', 'read_file'],
        denies: floor,
        schema: false,
      }),
    ).toEqual(['run_shell_command', 'read_file']);
  });

  // Denies are applied after the allowlist, so naming a floor tool never
  // brings it back.
  //
  // 日本語
  // 許可リストを適用した後で拒否ルールを適用するため、
  // ワークフロー全体で拒否されるツールを指定しても使えるようにはなりません。
  it('removes floor and deny entries, MCP patterns included', () => {
    expect(
      narrowAgentTools({
        requested: [
          'agent',
          'read_file',
          'mcp__github__create_issue',
          'mcp__warehouse__query',
        ],
        requestedNames: [
          'agent',
          'read_file',
          'mcp__github__create_issue',
          'mcp__warehouse__query',
        ],
        denies: [...floor, 'mcp__github'],
        schema: false,
      }),
    ).toEqual(['read_file', 'mcp__warehouse__query']);
  });

  // 【補足】エージェント種別が許可するツールとの共通部分だけが残る（Shell は種別側に無いので除外）。
  it('bounds the list by the agent type allowlist', () => {
    expect(
      narrowAgentTools({
        requested: ['Shell', 'ReadFile'],
        requestedNames: ['run_shell_command', 'read_file'],
        agentTypeTools: ['ReadFile', 'grep_search'],
        agentTypeToolNames: ['read_file', 'grep_search'],
        denies: floor,
        schema: false,
      }),
    ).toEqual(['read_file']);
  });

  // The agent type's own list is compared by exact resolved name, the same
  // way its declaration filter reads it: a pattern there admits nothing.
  //
  // 日本語
  // エージェント種別自身のリストは、ツールの宣言を絞る処理と同じ方法で
  // 解決済みの名前と完全一致を確認します。パターンでは何も許可されません。
  it('gives an agent type pattern no power to admit a requested tool', () => {
    expect(() =>
      narrowAgentTools({
        requested: ['mcp__github__create_issue'],
        requestedNames: ['mcp__github__create_issue'],
        agentTypeTools: ['mcp__github__*'],
        agentTypeToolNames: ['mcp__github__*'],
        denies: floor,
        schema: false,
      }),
    ).toThrow(/none of "mcp__github__create_issue" is among the tools/);
  });

  // 【補足】共通部分が空なら、黙って空のツール一覧にせず、両方のリストを示すエラーにする。
  it('names both lists as written when they share no tool', () => {
    expect(() =>
      narrowAgentTools({
        requested: ['Shell'],
        requestedNames: ['run_shell_command'],
        agentTypeTools: ['ReadFile'],
        agentTypeToolNames: ['read_file'],
        denies: floor,
        schema: false,
      }),
    ).toThrow(
      'agent({tools, agentType}): none of "Shell" is among the tools the agent type allows ("ReadFile").',
    );
  });

  it('refuses a list whose every tool is denied, naming the entries as written', () => {
    expect(() =>
      narrowAgentTools({
        requested: ['Shell', 'agent'],
        requestedNames: ['run_shell_command', 'agent'],
        denies: [...floor, 'run_shell_command'],
        schema: false,
      }),
    ).toThrow(/every tool in "Shell", "agent" is denied for this agent/);
  });

  // 【補足】スキーマ（構造化出力）付きのエージェントには結果を返すための structured_output ツールを自動で追加する。
  // すでに含まれている場合は重複させない。
  it('adds structured_output once for a schema agent', () => {
    expect(
      narrowAgentTools({
        requested: ['read_file'],
        requestedNames: ['read_file'],
        agentTypeTools: ['read_file'],
        agentTypeToolNames: ['read_file'],
        denies: floor,
        schema: true,
      }),
    ).toEqual(['read_file', 'structured_output']);
    expect(
      narrowAgentTools({
        requested: ['structured_output', 'read_file'],
        requestedNames: ['structured_output', 'read_file'],
        denies: floor,
        schema: true,
      }),
    ).toEqual(['structured_output', 'read_file']);
  });

  // 【補足】別表記（表示名と内部名）で同じツールを 2 回指定しても、1 つにまとめる。
  it('collapses two spellings that resolve to one tool', () => {
    expect(
      narrowAgentTools({
        requested: ['query (warehouse MCP Server)', 'mcp__warehouse__query'],
        requestedNames: ['mcp__warehouse__query', 'mcp__warehouse__query'],
        denies: floor,
        schema: false,
      }),
    ).toEqual(['mcp__warehouse__query']);
  });
});
