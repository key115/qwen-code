/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';

import type { LoadedPlugin } from '../types.js';
import {
  getPluginContentValidationError,
  hasInstallablePluginContent,
} from './pluginContentValidation.js';

// 【補足】このファイルの役割: pluginContentValidation.ts の単体テスト。
// - hasInstallablePluginContent(): 読み込んだプラグイン（LoadedPlugin）に、インストールする意味のある
//   中身（コマンド・エージェント・スキル・出力スタイル・ワークフロー・bin・フック・MCP サーバー等）が
//   1 つでもあるかを判定する。
// - getPluginContentValidationError(): 中身が何もないとき、ユーザー向けのエラーメッセージを返す。
// これらは plugins/validation/validatePlugin.ts や plugins/management/pluginOperations.ts から使われ、
// 「空のプラグインを誤ってインストールしてしまう」ことを防ぐ。

// 【補足】テスト用の LoadedPlugin を作るヘルパー。最低限の項目だけを埋め、
// overrides で特定のフィールド（commandsPath など）を上書きする。
// `as unknown as LoadedPlugin` は、型の全フィールドを満たさないオブジェクトを
// 強制的にその型として扱う二段キャスト（テストで必要な部分だけ用意するための常套手段）。

function makePlugin(overrides: Record<string, unknown> = {}): LoadedPlugin {
  return {
    name: 'test-plugin',
    manifest: { name: 'test-plugin' },
    path: '/plugins/test-plugin',
    source: 'local',
    repository: 'local',
    enabled: true,
    ...overrides,
  } as unknown as LoadedPlugin;
}

// 【補足】「これが 1 つあればインストール可能」と見なされるべき項目の一覧。
// 各要素は [テスト名に出す項目名, makePlugin() に渡す上書き値] のタプル。
// 単数形（commandsPath）はプラグイン標準ディレクトリ、複数形（commandsPaths）は
// マニフェストで追加指定されたパス群を表す【推測】。どちらも判定対象になることを確認する。
const CONTENT_CASES: Array<[string, Record<string, unknown>]> = [
  ['commandsPath', { commandsPath: '/plugins/test-plugin/commands' }],
  ['agentsPath', { agentsPath: '/plugins/test-plugin/agents' }],
  ['skillsPath', { skillsPath: '/plugins/test-plugin/skills' }],
  [
    'outputStylesPath',
    { outputStylesPath: '/plugins/test-plugin/output-styles' },
  ],
  ['workflowsPath', { workflowsPath: '/plugins/test-plugin/workflows' }],
  ['binPath', { binPath: '/plugins/test-plugin/bin' }],
  ['hooksConfig', { hooksConfig: { hooks: { UserPromptSubmit: [] } } }],
  [
    'mcpServers',
    { mcpServers: { example: { command: 'node', args: ['server.js'] } } },
  ],
  ['commandsPaths', { commandsPaths: ['/plugins/test-plugin/custom-command'] }],
  ['agentsPaths', { agentsPaths: ['/plugins/test-plugin/custom-agent'] }],
  ['skillsPaths', { skillsPaths: ['/plugins/test-plugin/custom-skill'] }],
  [
    'outputStylesPaths',
    { outputStylesPaths: ['/plugins/test-plugin/custom-output-style'] },
  ],
  [
    'workflowsPaths',
    { workflowsPaths: ['/plugins/test-plugin/custom-workflow'] },
  ],
  [
    'commandsMetadata',
    { commandsMetadata: { hello: { description: 'Say hello' } } },
  ],
];

describe('pluginContentValidation', () => {
  // 【補足】it.each は表駆動テスト（JUnit の @ParameterizedTest に相当）。
  // CONTENT_CASES の各行について、テスト名の %s に項目名が入り、1 ケースずつ実行される。
  it.each(CONTENT_CASES)('recognizes %s as installable content', (_name, content) => {
    expect(hasInstallablePluginContent(makePlugin(content))).toBe(true);
  });

  // 【補足】中身が何も無い場合に加え、複数形の配列が空・metadata が空オブジェクトの場合も
  // 「中身あり」と誤判定しないこと（フィールドの存在だけで true にしないこと）を確認する。
  it('rejects a plugin without installable content', () => {
    expect(hasInstallablePluginContent(makePlugin())).toBe(false);
    expect(
      hasInstallablePluginContent(
        makePlugin({
          commandsPaths: [],
          agentsPaths: [],
          skillsPaths: [],
          outputStylesPaths: [],
          workflowsPaths: [],
          commandsMetadata: {},
        }),
      ),
    ).toBe(false);
  });

  it('returns no validation error when content is installable', () => {
    expect(
      getPluginContentValidationError(
        makePlugin({ skillsPath: '/plugins/test-plugin/skills' }),
        '/plugins/test-plugin',
      ),
    ).toBeUndefined();
  });

  // 【補足】エラーメッセージにプラグインのパスと、本来置くべきもの
  // （commands/ ディレクトリ、hooks/hooks.json、.mcp.json など）の例が含まれることを検証する。
  // ユーザーが「何を置けばよいか」をメッセージから判断できるようにするため。
  it('reports the plugin path and expected content when none is installable', () => {
    const error = getPluginContentValidationError(
      makePlugin(),
      '/plugins/test-plugin',
    );

    expect(error).toContain('No plugin content found in "/plugins/test-plugin"');
    expect(error).toContain('commands/');
    expect(error).toContain('hooks/hooks.json');
    expect(error).toContain('.mcp.json');
  });
});
