/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: pluginResourceCollector.ts の collectPluginResources() のテスト。
// プラグインが提供するスキル・エージェント・フックなどの「一覧（インベントリ）」が正しく集められるか、
// そして一部が壊れていても他の情報が失われない（障害の局所化）かを検証する。
// 実ファイルを一時ディレクトリ（mkdtemp）に作って本物のローダー loadPluginFromDirectory() を通すテストと、
// LoadedPlugin オブジェクトを直接組み立てる軽量テスト（makePlugin）の 2 種類がある。
import { BRAND_PLUGIN_META_DIR } from '../../config/brand.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { loadPluginFromDirectory } from '../pluginLoader.js';
import { collectPluginResources } from './pluginResourceCollector.js';
import type { LoadedPlugin } from '../types.js';
import { runLogger } from '../../utils/runLogger.js';
import { drainSkillLoadErrors } from '@qwen-code/resource';

// 【補足】テスト中に作った一時ディレクトリを記録し、afterEach でまとめて削除する。
const tempDirs: string[] = [];

// 【補足】各テスト後の後片付け:
// 1. vi.restoreAllMocks() で spyOn したモック（runLogger.warn など）を元に戻す。
// 2. drainSkillLoadErrors() でスキル読み込みエラーのグローバルな蓄積を空にし、次のテストへ持ち越さない。
// 3. tempDirs.splice(0) で配列を空にしつつ中身を取り出し、一時ディレクトリを再帰削除する。
afterEach(async () => {
  vi.restoreAllMocks();
  drainSkillLoadErrors();
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

// 【補足】テスト用の LoadedPlugin を最小構成で作るヘルパー。
// Partial<LoadedPlugin>（全プロパティを省略可能にした型）で一部だけ上書きできる。
// `as never` は manifest の厳密な型チェックを回避するためのテスト専用のキャスト。
function makePlugin(
  name: string,
  overrides: Partial<LoadedPlugin> = {},
): LoadedPlugin {
  return {
    name,
    manifest: { name, version: '1.0.0' } as never,
    path: `/plugins/${name}`,
    source: 'test',
    repository: 'test',
    ...overrides,
  };
}

describe('collectPluginResources', () => {
  // 【補足】正規のローダー（loadPluginFromDirectory → loadSkillFromFile）経由で、SKILL.md の
  // frontmatter（先頭の --- で囲まれた YAML）から name / description / argument-hint を取り出せるかを検証。
  // argument-hint はケバブケースだが結果では argumentHint（キャメルケース）になる点がポイント。
  // 最後に drainSkillLoadErrors() が空であることで、読み込みエラーが出ていないことも確認している。
  it('collects Plugin Skill metadata through the canonical loader', async () => {
    const pluginDir = await mkdtemp(
      join(tmpdir(), 'plugin-skill-resource-collector-test-'),
    );
    tempDirs.push(pluginDir);
    await mkdir(join(pluginDir, BRAND_PLUGIN_META_DIR), { recursive: true });
    await mkdir(join(pluginDir, 'skills', 'repro-skill'), { recursive: true });
    await writeFile(
      join(pluginDir, BRAND_PLUGIN_META_DIR, 'plugin.json'),
      JSON.stringify({
        name: 'plugin-skill-frontmatter-repro',
        version: '1.0.0',
      }),
    );
    await writeFile(
      join(pluginDir, 'skills', 'repro-skill', 'SKILL.md'),
      [
        '---',
        'name: repro-skill',
        'description: Demonstrates extended Skill metadata collection',
        'argument-hint: "[file]"',
        '---',
        '',
        '# Reproduction Skill',
      ].join('\n'),
    );

    const loaded = await loadPluginFromDirectory(
      pluginDir,
      'local',
      'test',
    );
    expect(loaded.ok).toBe(true);
    // 【補足】loaded は ok フラグで成功/失敗を区別するユニオン型。この return は型の絞り込み（narrowing）用で、
    // 以降 loaded.plugin に安全にアクセスできるようになる。
    if (!loaded.ok) return;

    // 【補足】プラグイン読み込み時点で溜まったエラーを一度捨て、collectPluginResources() 由来のエラーだけを見る。
    drainSkillLoadErrors();
    const resources = await collectPluginResources(loaded.plugin);

    expect(resources.skills).toEqual([
      {
        name: 'repro-skill',
        description: 'Demonstrates extended Skill metadata collection',
        argumentHint: '[file]',
      },
    ]);
    expect(drainSkillLoadErrors()).toEqual([]);
  });

  // 【補足】plugin.json の agents にディレクトリではなく単一の .md ファイルを指定した場合も
  // エージェントとして収集されることを検証。名前は「プラグイン名:エージェント名」の形で名前空間化される。
  it('collects an Agent declared as a single Markdown file', async () => {
    const pluginDir = await mkdtemp(
      join(tmpdir(), 'plugin-resource-collector-test-'),
    );
    tempDirs.push(pluginDir);
    await mkdir(join(pluginDir, BRAND_PLUGIN_META_DIR), { recursive: true });
    await mkdir(join(pluginDir, 'agents'), { recursive: true });
    await writeFile(
      join(pluginDir, BRAND_PLUGIN_META_DIR, 'plugin.json'),
      JSON.stringify({
        name: 'single-file-plugin',
        version: '1.0.0',
        description: 'Plugin with an explicit agent file',
        agents: './agents/reviewer.md',
      }),
    );
    await writeFile(
      join(pluginDir, 'agents', 'reviewer.md'),
      '---\nname: reviewer\ndescription: Reviews code\ncolor: blue\n---\nReview carefully.',
    );

    const loaded = await loadPluginFromDirectory(
      pluginDir,
      'test',
      'test',
    );
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;

    const resources = await collectPluginResources(loaded.plugin);

    expect(resources.agents).toEqual([
      {
        name: 'single-file-plugin:reviewer',
        description: 'Reviews code',
        color: 'blue',
      },
    ]);
  });

  // 【補足】あるプラグインのフック定義が壊れていても（hooks が配列でなくオブジェクト）、
  // 1. そのプラグインの結果が欠落しないこと、2. 正常なプラグインに影響しないこと、
  // 3. 壊れたプラグイン内でも正しい定義（matcher: 'Read'）だけは残ること、を検証する。
  // 一覧表示で 1 つの不正なプラグインが全体を壊さないための回帰テスト。
  // `as unknown as` は意図的に不正な形のデータを型チェックをすり抜けて渡すための二段キャスト。
  it('keeps every plugin when one has a malformed hook definition', async () => {
    const healthyPlugin = makePlugin('healthy-plugin', {
      hooksConfig: {
        PreToolUse: [
          {
            matcher: 'Read',
            hooks: [{ type: 'command', command: 'echo healthy' }],
          },
        ],
      },
    } as Partial<LoadedPlugin>);
    const malformedPlugin = makePlugin('malformed-plugin', {
      hooksConfig: {
        PreToolUse: [
          { matcher: 'Write', hooks: { type: 'command' } },
          {
            matcher: 'Read',
            hooks: [{ type: 'command', command: 'echo valid' }],
          },
        ],
      },
    } as unknown as Partial<LoadedPlugin>);

    const plugins = await Promise.all(
      [healthyPlugin, malformedPlugin].map(async (plugin) => ({
        name: plugin.name,
        resources: await collectPluginResources(plugin),
      })),
    );

    expect(plugins.map((plugin) => plugin.name)).toEqual([
      'healthy-plugin',
      'malformed-plugin',
    ]);
    expect(plugins[0].resources.hooks).toEqual([
      { event: 'PreToolUse', matcher: 'Read', type: 'command' },
    ]);
    expect(plugins[1].resources.hooks).toEqual([
      { event: 'PreToolUse', matcher: 'Read', type: 'command' },
    ]);
  });

  // 【補足】リソース種別ごとの収集処理の 1 つ（ここでは mcpServers）が例外を投げても、
  // その種別は空配列になり、他の種別（hooks）は正常に返り、警告ログが出ることを検証する。
  // Object.defineProperty で getter を定義し、プロパティにアクセスした瞬間に例外が出る状況を再現している。
  // runLogger.warn は spyOn + mockImplementation で出力を抑止しつつ呼び出し内容を検査する。
  it('keeps healthy resources when one component collector throws', async () => {
    const warnSpy = vi.spyOn(runLogger, 'warn').mockImplementation(() => {});
    const plugin = makePlugin('partial-plugin', {
      hooksConfig: {
        PreToolUse: [
          {
            matcher: 'Read',
            hooks: [{ type: 'command', command: 'echo healthy' }],
          },
        ],
      },
    } as Partial<LoadedPlugin>);
    Object.defineProperty(plugin, 'mcpServers', {
      get() {
        throw new Error('broken MCP projection');
      },
    });

    const resources = await collectPluginResources(plugin);

    expect(resources.mcpServers).toEqual([]);
    expect(resources.hooks).toEqual([
      { event: 'PreToolUse', matcher: 'Read', type: 'command' },
    ]);
    expect(warnSpy).toHaveBeenCalledWith(
      '[Plugin Resource Collector] Failed to collect mcpServers for plugin "partial-plugin": broken MCP projection',
    );
  });
});
