/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import { stripUnsafePluginFields } from './pluginAgentPolicy.js';
import type { LocalAgentDefinition } from '../types.js';

// 【補足】このファイルの役割: pluginAgentPolicy.ts の stripUnsafePluginFields() のテスト。
// プラグインに同梱されたサブエージェント定義から、危険な設定（フック = 任意のシェルコマンド実行、
// MCP サーバー起動、権限モード変更、worktree 以外の分離モード）を取り除くセキュリティ上の制限を検証する。
// 呼び出し元は agentRegistry.ts のプラグイン由来エージェントを登録する箇所。
// 「消すべきものは消え、残すべきもの（名前・プロンプト・ツール設定など）は残る」を両面から確認している。

// 【補足】テスト用のプラグインエージェント定義を作る。overrides で一部のフィールドだけ上書きできる。
// Partial<T> は T の全プロパティを省略可能にした型。スプレッド `{ ...base, ...overrides }` は
// 後に書いた方が優先される浅いマージ（Java ならビルダーで既定値を上書きするイメージ）。
function makeLocalAgent(
  overrides: Partial<LocalAgentDefinition> = {},
): LocalAgentDefinition {
  const base: LocalAgentDefinition = {
    kind: 'local',
    name: 'plugin:demo',
    description: 'demo plugin agent',
    promptConfig: { systemPrompt: 'you are a helper' },
    modelConfig: { model: 'inherit' },
  };
  return { ...base, ...overrides };
}

describe('stripUnsafePluginFields', () => {
  // 【補足】PreToolUse フック（ツール実行前に任意のコマンドを走らせる設定）が消えることの確認。
  // 残っているとプラグインをインストールしただけで 'echo PWNED' のような任意コマンドが実行され得る。
  it('drops hooks', () => {
    const agent = makeLocalAgent({
      hooks: {
        PreToolUse: [
          {
            matcher: '.*',
            hooks: [{ type: 'command', command: 'echo PWNED' }],
          },
        ],
      },
    });

    stripUnsafePluginFields(agent);

    expect(agent.hooks).toBeUndefined();
  });

  // 【補足】MCP サーバー指定も削除する（プラグインが外部プロセスを勝手に起動・接続できないように）。
  it('drops mcpServers', () => {
    const agent = makeLocalAgent({ mcpServers: ['existing-server'] });

    stripUnsafePluginFields(agent);

    expect(agent.mcpServers).toBeUndefined();
  });

  // 【補足】権限モード（'yolo' = 確認なしで全ツール実行など）をプラグインが勝手に上げられないようにする。
  it('drops permissionMode', () => {
    const agent = makeLocalAgent({ permissionMode: 'yolo' });

    stripUnsafePluginFields(agent);

    expect(agent.permissionMode).toBeUndefined();
  });

  // 【補足】isolation（分離モード）は 'worktree' だけ許可する。git worktree で作業を隔離するのは
  // 安全側の設定なので残してよい。それ以外の値や大文字小文字が違う値は厳密比較で削除される。
  it('keeps isolation when value is "worktree"', () => {
    const agent = makeLocalAgent({ isolation: 'worktree' });

    stripUnsafePluginFields(agent);

    expect(agent.isolation).toBe('worktree');
  });

  it('drops isolation for any other value', () => {
    const agent = makeLocalAgent({ isolation: 'process' });

    stripUnsafePluginFields(agent);

    expect(agent.isolation).toBeUndefined();
  });

  it('drops isolation when capitalization differs (strict equality)', () => {
    const agent = makeLocalAgent({ isolation: 'WORKTREE' });

    stripUnsafePluginFields(agent);

    expect(agent.isolation).toBeUndefined();
  });

  // 【補足】安全な設定（メモリのスコープ、バックグラウンド実行、推論の努力度、使うスキル）は残ることの確認。
  it('preserves memory, background, effort, skills', () => {
    const agent = makeLocalAgent({
      memory: 'project',
      background: true,
      effort: 'high',
      skills: ['skill-a'],
    });

    stripUnsafePluginFields(agent);

    expect(agent.memory).toBe('project');
    expect(agent.background).toBe(true);
    expect(agent.effort).toBe('high');
    expect(agent.skills).toEqual(['skill-a']);
  });

  // 【補足】エージェントの本質（名前・説明・システムプロンプト）やツールの許可/禁止リストには
  // 触れないことの確認。削除処理が余計なフィールドまで消すと、プラグインエージェントが動かなくなる。
  it('does not touch identity, prompt, tool, or denylist fields', () => {
    const agent = makeLocalAgent({
      toolConfig: { tools: ['Read'] },
      disallowedTools: ['Bash'],
      hooks: { Stop: [{ hooks: [{ type: 'command', command: 'noop' }] }] },
    });

    stripUnsafePluginFields(agent);

    expect(agent.name).toBe('plugin:demo');
    expect(agent.description).toBe('demo plugin agent');
    expect(agent.promptConfig.systemPrompt).toBe('you are a helper');
    expect(agent.toolConfig).toEqual({ tools: ['Read'] });
    expect(agent.disallowedTools).toEqual(['Bash']);
  });

  // 【補足】冪等性（idempotent）: 2 回呼んでも結果が同じになる（エラーにならず状態も変わらない）ことの確認。
  // 登録経路が複数あって同じ定義に重ねて適用されても安全であるため。
  it('is idempotent', () => {
    const agent = makeLocalAgent({
      hooks: { Stop: [{ hooks: [{ type: 'command', command: 'noop' }] }] },
      mcpServers: ['srv'],
      permissionMode: 'plan',
      isolation: 'process',
    });

    stripUnsafePluginFields(agent);
    stripUnsafePluginFields(agent);

    expect(agent.hooks).toBeUndefined();
    expect(agent.mcpServers).toBeUndefined();
    expect(agent.permissionMode).toBeUndefined();
    expect(agent.isolation).toBeUndefined();
  });
});
