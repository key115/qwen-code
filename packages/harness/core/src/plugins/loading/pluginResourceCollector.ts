/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 読み込み済みプラグインが「何を提供しているか」の一覧（インベントリ）を作る。
// スキル・サブエージェント・MCP サーバー・スラッシュコマンド・フックの名前や説明を集めて返すだけで、
// 実際の登録・実行はしない（一覧表示・検証レポート用の読み取り専用の投影）。
// 主な呼び出し元: plugins/management/pluginManager.ts（プラグイン一覧の resources 欄）、
// plugins/validation/validatePlugin.ts（プラグイン検証レポート）。

import { loadAgentsFromPath } from '../../agents/registry/agentLoader.js';
import { loadPluginCommands } from '../loadPluginCommands.js';
import { walkPluginMarkdown } from './walkPluginMarkdown.js';
import { loadSkillFromFile } from '@qwen-code/resource';
import type { LoadedPlugin } from '../types.js';
import { getErrorMessage } from '../../utils/errors.js';
import { runLogger } from '../../utils/runLogger.js';

// 【補足】以下の *Info 型は、一覧表示に必要な最小限の情報だけを持つ軽量な表現。
export interface PluginSkillInfo {
  name: string;
  description?: string;
  argumentHint?: string;
}

export interface PluginAgentInfo {
  name: string;
  description?: string;
  color?: string;
}

export interface PluginMcpServerInfo {
  name: string;
  description?: string;
  type?: string;
}

export interface PluginCommandInfo {
  name: string;
  description?: string;
  argumentHint?: string;
}

export interface PluginHookInfo {
  event: string;
  matcher?: string;
  type: string;
}

// 【補足】collectPluginResources() の戻り値。リソース種別ごとの一覧。
export interface PluginResources {
  skills: PluginSkillInfo[];
  agents: PluginAgentInfo[];
  mcpServers: PluginMcpServerInfo[];
  commands: PluginCommandInfo[];
  hooks: PluginHookInfo[];
}

// 【補足】5 種類のリソースを Promise.all で並行に収集する。各収集は collectResourceSafely で包んでいるので、
// 1 種類が失敗しても他は収集でき、失敗した種類は空配列になる。
// 配列の分割代入 `const [a, b] = await Promise.all([...])` で結果を順番どおりに受け取る。
export async function collectPluginResources(
  plugin: LoadedPlugin,
): Promise<PluginResources> {
  const [skills, agents, mcpServers, commands, hooks] = await Promise.all([
    collectResourceSafely(plugin, 'skills', () => collectSkills(plugin)),
    collectResourceSafely(plugin, 'agents', () => collectAgents(plugin)),
    collectResourceSafely(plugin, 'mcpServers', () =>
      collectMcpServers(plugin),
    ),
    collectResourceSafely(plugin, 'commands', () => collectCommands(plugin)),
    collectResourceSafely(plugin, 'hooks', () => collectHooks(plugin)),
  ]);

  return {
    skills,
    agents,
    mcpServers,
    commands,
    hooks,
  };
}

/**
 * Resource inventory is a best-effort projection of an already loaded plugin.
 * A broken component must not hide the plugin or its healthy components from
 * list consumers such as the SDK control protocol.
 *
 * 日本語
 * リソースの一覧は、すでに読み込み済みのプラグインをベストエフォートで投影したもの。
 * 壊れたコンポーネントが 1 つあっても、プラグイン自体やその正常なコンポーネントが
 * 一覧の利用者（SDK のコントロールプロトコル等）から見えなくなってはならない。
 * 【補足】`<T>` はジェネリクス（Java と同様）。`keyof PluginResources` は 'skills' | 'agents' | ... のユニオン型。
 */
async function collectResourceSafely<T>(
  plugin: LoadedPlugin,
  resourceType: keyof PluginResources,
  collect: () => T[] | Promise<T[]>,
): Promise<T[]> {
  try {
    return await collect();
  } catch (error) {
    runLogger.warn(
      `[Plugin Resource Collector] Failed to collect ${resourceType} for plugin "${plugin.name}": ${getErrorMessage(error)}`,
    );
    return [];
  }
}

// 【補足】スキルディレクトリ配下の SKILL.md を探し、各スキルの名前・説明を集める。
// stopAtSkillDir: true により、SKILL.md のあるディレクトリより下は再帰しない。
async function collectSkills(plugin: LoadedPlugin): Promise<PluginSkillInfo[]> {
  const dirs = [
    ...(plugin.skillsPath ? [plugin.skillsPath] : []),
    ...(plugin.skillsPaths ?? []),
  ];
  if (dirs.length === 0) return [];

  const results: PluginSkillInfo[] = [];

  for (const dir of dirs) {
    await walkPluginMarkdown(dir, async (filePath) => {
      if (!filePath.toLowerCase().endsWith('skill.md')) return;
      try {
        const skill = await loadSkillFromFile(filePath);
        if (skill) {
          results.push({
            name: skill.displayName ?? skill.name,
            description: skill.description,
            argumentHint: skill.argumentHint,
          });
        }
      } catch {
        // Skip unreadable files （読めないファイルはスキップする）
      }
    }, { stopAtSkillDir: true });
  }

  return results;
}

// 【補足】agents ディレクトリからサブエージェント定義を読み込む（agents/registry/agentLoader.ts の loadAgentsFromPath を流用）。
async function collectAgents(plugin: LoadedPlugin): Promise<PluginAgentInfo[]> {
  const sources = [
    ...(plugin.agentsPath ? [plugin.agentsPath] : []),
    ...(plugin.agentsPaths ?? []),
  ];
  if (sources.length === 0) return [];

  const results: PluginAgentInfo[] = [];

  for (const sourcePath of sources) {
    const loadResult = await loadAgentsFromPath(sourcePath, {
      pluginName: plugin.name,
    });
    if (!loadResult) continue;
    for (const agent of loadResult.agents) {
      results.push({
        name: agent.name,
        description: agent.description,
        color: agent.color,
      });
    }
  }

  return results;
}

// 【補足】MCP サーバー設定のキー名を一覧化する。type 未指定は標準入出力経由の 'stdio' とみなす。
function collectMcpServers(plugin: LoadedPlugin): PluginMcpServerInfo[] {
  if (!plugin.mcpServers) return [];

  return Object.entries(plugin.mcpServers).map(([name, config]) => ({
    name,
    description: config.description,
    type: config.type ?? 'stdio',
  }));
}

// 【補足】loadPluginCommands（loadPluginCommands.ts）でコマンド定義を読み、名前と説明だけ取り出す。
function collectCommands(plugin: LoadedPlugin): PluginCommandInfo[] {
  const commands = loadPluginCommands(plugin);
  return commands.map((cmd) => ({
    name: cmd.name,
    description: cmd.description || undefined,
    argumentHint: cmd.argumentHint,
  }));
}

// 【補足】フック設定（hooks.json 相当）を走査してフック一覧を作る。想定する形:
//   { "PreToolUse": [ { matcher: "Bash", hooks: [ { type: "command", ... } ] } ], ... }
// 外部ファイル由来で型が保証されないため `unknown` として受け取り、各段階で形を確認しながら取り出す。
function collectHooks(plugin: LoadedPlugin): PluginHookInfo[] {
  const hooksConfig: unknown = plugin.hooksConfig;
  if (
    !hooksConfig ||
    typeof hooksConfig !== 'object' ||
    Array.isArray(hooksConfig)
  ) {
    return [];
  }

  const results: PluginHookInfo[] = [];

  for (const [event, definitions] of Object.entries(hooksConfig)) {
    if (!Array.isArray(definitions)) continue;
    for (const def of definitions) {
      if (!def || typeof def !== 'object') continue;

      const { hooks, matcher } = def as {
        hooks?: unknown;
        matcher?: unknown;
      };
      if (!Array.isArray(hooks)) continue;

      for (const hook of hooks) {
        if (
          !hook ||
          typeof hook !== 'object' ||
          !('type' in hook) ||
          typeof hook.type !== 'string'
        ) {
          continue;
        }
        results.push({
          event,
          matcher: typeof matcher === 'string' ? matcher : undefined,
          type: hook.type,
        });
      }
    }
  }

  return results;
}
