/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * PluginComponentsDisplay — Shows individual resource names for a plugin.
 *
 * Reads the plugin's command, agent, and skill directories asynchronously
 * to display the exact names of each resource, rather than just a flat
 * "Commands, Skills, MCP Servers (2)" summary.
 */
// プラグインが提供するリソースの個別の名前を表示する。
// 種類と件数をまとめて表示するだけでなく、コマンド、エージェント、スキルの各ディレクトリを非同期で読んで各リソースの名前を示す。

// 【補足】このファイルの役割: プラグイン詳細画面の「Components:」欄。プラグインが提供する
// スラッシュコマンド・サブエージェント・スキル・フック・MCP サーバー・出力スタイルの名前を一覧表示する。
// - 呼び出し元: InstalledPluginsView.tsx の plugin-details 表示。
// - ファイルシステムを node:fs/promises（Promise ベースの非同期 API）で読むため、表示まで少し時間がかかる。
// - 読み取り失敗（ディレクトリがない等）はすべて空配列として扱い、画面をエラーで止めない。
import type React from 'react';
import { useState, useEffect } from 'react';
import { Box, Text } from 'ink';
import { readdir, readFile, stat } from 'node:fs/promises';
import * as path from 'node:path';
import {
  FRONTMATTER_REGEX,
  deriveCommandName,
  type LoadedPlugin,
} from '@qwen-code/core';
import { theme } from '../../semantic-colors.js';

// ---------------------------------------------------------------------------
// Directory reading helpers
// ---------------------------------------------------------------------------
// ディレクトリを読み込む補助関数

/**
 * Reads .md file base names from a directory (non-recursive by default).
 * Used for agents which follow the `<name>.md` convention.
 * When `recursive` is true, also scans subdirectories (used for output styles).
 */
// ディレクトリ内の .md ファイルの拡張子を除いた名前を取得する。
// 既定では直下だけを調べ、<name>.md の規約に従うエージェントに使う。
// 出力スタイルでは recursive を有効にして、サブディレクトリも調べる。
async function getBaseFileNames(
  dirPath: string,
  options?: { recursive?: boolean },
): Promise<string[]> {
  try {
    const entries = await readdir(dirPath, { withFileTypes: true });
    const names: string[] = [];
    for (const entry of entries) {
      if (entry.isFile() && entry.name.endsWith('.md')) {
        names.push(path.basename(entry.name, '.md'));
      } else if (entry.isDirectory() && options?.recursive) {
        const nested = await getBaseFileNames(
          path.join(dirPath, entry.name),
          options,
        );
        names.push(...nested);
      }
    }
    return names;
  } catch {
    return [];
  }
}

/**
 * Scans a command directory recursively and returns namespaced command names
 * derived from the file path (e.g. `commands/foo/bar.md` → `foo:bar`). Matches
 * the identity scheme used by the slash menu.
 */
// コマンドのディレクトリを再帰的に調べ、ファイルパスから名前空間付きのコマンド名を作る。
// たとえば commands/foo/bar.md は foo:bar になる。
// スラッシュコマンドのメニューと同じ命名規則を使う。
async function getCommandNamesFromDir(
  baseDir: string,
  currentDir: string = baseDir,
): Promise<string[]> {
  try {
    const entries = await readdir(currentDir, { withFileTypes: true });
    const names: string[] = [];
    const mdFiles = entries.filter(
      (e) => e.isFile() && e.name.endsWith('.md'),
    );
    const skillEntry = mdFiles.find((e) => /^skill\.md$/i.test(e.name));
    // Mirror runtime suppression: SKILL.md hides sibling .md files in the
    // same directory; subdirectories are unaffected.
    // 実行時と同様に、SKILL.md があれば同じディレクトリの他の .md ファイルを隠す。
    // サブディレクトリには影響しない。
    // 【補足】displayBase は deriveCommandName（core 側）が返す表示用の名前（例: foo:bar）。
    // 実際のコマンド登録と同じ関数を使うことで、一覧と / メニューで名前が食い違わないようにしている。
    const mdToProcess = skillEntry ? [skillEntry] : mdFiles;
    for (const entry of mdToProcess) {
      const full = path.join(currentDir, entry.name);
      const derived = deriveCommandName({
        filePath: full,
        baseDir,
        isSkillFile: /^skill\.md$/i.test(entry.name),
      });
      if (derived) names.push(derived.displayBase);
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        const nested = await getCommandNamesFromDir(
          baseDir,
          path.join(currentDir, entry.name),
        );
        names.push(...nested);
      }
    }
    return names;
  } catch {
    return [];
  }
}

// 【補足】SKILL.md 先頭のフロントマター（--- で囲まれた YAML 風メタデータ）から `name:` の値を取り出す。
// 前後の引用符は外す（例: name: "my-skill" → my-skill）。見つからなければ fallbackName（ディレクトリ名）を返す。
async function getSkillNameFromFile(
  filePath: string,
  fallbackName: string,
): Promise<string> {
  try {
    const content = await readFile(filePath, 'utf-8');
    const match = content.match(FRONTMATTER_REGEX);
    if (match) {
      const nameMatch = match[1].match(/^name:\s*(.+)$/m);
      if (nameMatch) {
        return nameMatch[1].trim().replace(/^["'](.+)["']$/, '$1');
      }
    }
  } catch {
    // Fall through to fallback
    // 通常の取得に失敗したら代替処理に進む。
  }
  return fallbackName;
}

/**
 * Reads skill names from a skills directory.
 * Supports two patterns:
 * 1. Direct: SKILL.md at the top level — parses frontmatter for the real name
 * 2. Subdirectory: each subdirectory containing SKILL.md uses the directory name
 */
// スキルのディレクトリから名前を読み取る。
// 直下に SKILL.md があればフロントマターから正式名を得る。
// サブディレクトリに SKILL.md があれば、それぞれのディレクトリ名を使う。
async function getSkillDirNames(dirPath: string): Promise<string[]> {
  try {
    const directSkillPath = path.join(dirPath, 'SKILL.md');
    try {
      const st = await stat(directSkillPath);
      if (st.isFile()) {
        const name = await getSkillNameFromFile(
          directSkillPath,
          path.basename(dirPath),
        );
        return [name];
      }
    } catch {
      // No direct SKILL.md — fall through to scan subdirs
      // 直下に SKILL.md がなければ、サブディレクトリを調べる。
    }

    const entries = await readdir(dirPath, { withFileTypes: true });
    const skillNames: string[] = [];
    for (const entry of entries) {
      if (entry.isDirectory() || entry.isSymbolicLink()) {
        const skillFilePath = path.join(dirPath, entry.name, 'SKILL.md');
        try {
          const st = await stat(skillFilePath);
          if (st.isFile()) {
            skillNames.push(entry.name);
          }
        } catch {
          // No SKILL.md in this directory — skip
          // このディレクトリに SKILL.md はないので飛ばす。
        }
      }
    }
    return skillNames;
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Resolved component names
// ---------------------------------------------------------------------------
// 取得したコンポーネント名

interface ResolvedComponents {
  commands: string[];
  agents: string[];
  skills: string[];
  hooks: string[];
  mcpServers: string[];
  outputStyles: string[];
}

/**
 * Collect all directory paths for a given resource type.
 */
// 指定したリソースの種類に対応するディレクトリパスをすべて集める。
function collectPaths(
  plugin: LoadedPlugin,
  conventionPath: string | undefined,
  manifestPaths: string[] | undefined,
): string[] {
  // 【補足】規約上の既定ディレクトリ（例: <plugin>/commands）と、マニフェスト（plugin.json）で追加指定された
  // ディレクトリを合わせる。相対パスはプラグインのルート基準で絶対パスにし、重複は除く。
  const paths: string[] = [];
  if (conventionPath) paths.push(conventionPath);
  if (manifestPaths) {
    for (const p of manifestPaths) {
      const fullPath = path.isAbsolute(p) ? p : path.join(plugin.path, p);
      if (!paths.includes(fullPath)) {
        paths.push(fullPath);
      }
    }
  }
  return paths;
}

/**
 * Asynchronously resolve all component names for a plugin.
 */
// プラグインが提供する全コンポーネントの名前を非同期で取得する。
async function resolveComponents(
  plugin: LoadedPlugin,
): Promise<ResolvedComponents> {
  // 【補足】種類ごとに名前を集め、includes で重複を除いて追加する。ディレクトリは順番に await で読む（直列）。
  // フックと MCP サーバーはファイルではなく、読み込み済みの設定オブジェクトのキーから名前を取る。
  const result: ResolvedComponents = {
    commands: [],
    agents: [],
    skills: [],
    hooks: [],
    mcpServers: [],
    outputStyles: [],
  };

  // Commands: read .md files from command directories with namespacing
  // コマンドのディレクトリから .md ファイルを読み取り、名前空間付きの名前にする。
  const cmdPaths = collectPaths(
    plugin,
    plugin.commandsPath,
    plugin.commandsPaths,
  );
  for (const dir of cmdPaths) {
    const names = await getCommandNamesFromDir(dir);
    for (const n of names) {
      if (!result.commands.includes(n)) result.commands.push(n);
    }
  }

  // Also include metadata-defined commands
  // メタデータで定義されたコマンドも含める。
  if (plugin.commandsMetadata) {
    for (const name of Object.keys(plugin.commandsMetadata)) {
      if (!result.commands.includes(name)) result.commands.push(name);
    }
  }

  // Agents: read .md files from agent directories
  // エージェントのディレクトリから .md ファイルを読み取る。
  const agentPaths = collectPaths(
    plugin,
    plugin.agentsPath,
    plugin.agentsPaths,
  );
  for (const dir of agentPaths) {
    const names = await getBaseFileNames(dir);
    for (const n of names) {
      if (!result.agents.includes(n)) result.agents.push(n);
    }
  }

  // Skills
  // スキル
  const skillPaths = collectPaths(
    plugin,
    plugin.skillsPath,
    plugin.skillsPaths,
  );
  for (const dir of skillPaths) {
    const names = await getSkillDirNames(dir);
    for (const n of names) {
      if (!result.skills.includes(n)) result.skills.push(n);
    }
  }

  // Hooks: from hooksConfig keys
  // フック名は hooksConfig のキーから取得する。
  if (plugin.hooksConfig) {
    result.hooks = Object.keys(plugin.hooksConfig);
  }

  // MCP Servers: from mcpServers keys
  // MCP サーバー名は mcpServers のキーから取得する。
  if (plugin.mcpServers) {
    result.mcpServers = Object.keys(plugin.mcpServers);
  }

  // Output Styles: read .md files from output-styles directories (recursive)
  // 出力スタイルは output-styles 以下を再帰的に調べて .md ファイルから取得する。
  const outputStylePaths = collectPaths(
    plugin,
    plugin.outputStylesPath,
    plugin.outputStylesPaths,
  );
  for (const dir of outputStylePaths) {
    const names = await getBaseFileNames(dir, { recursive: true });
    for (const n of names) {
      if (!result.outputStyles.includes(n)) result.outputStyles.push(n);
    }
  }

  return result;
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------
// コンポーネント

interface PluginComponentsDisplayProps {
  plugin: LoadedPlugin;
}

/**
 * Renders a detailed list of all resource names provided by a plugin.
 *
 * Uses `useEffect` to asynchronously read directories. Displays a loading
 * indicator while resolving, then shows each resource type with individual
 * names as a comma-joined list.
 */
// プラグインが提供するリソースを個別の名前で表示する。
// useEffect でディレクトリを非同期に読み取り、その間は読み込み中の印を表示する。
// 完了後はリソースの種類ごとに、個々の名前をコンマ区切りで並べる。
export function PluginComponentsDisplay({
  plugin,
}: PluginComponentsDisplayProps): React.JSX.Element | null {
  const [components, setComponents] = useState<ResolvedComponents | null>(null);

  // 【補足】plugin が変わるたびに非同期で読み直す。cancelled フラグで、古いプラグインの結果が
  // 遅れて届いても上書きしないようにしている（画面を閉じた後の setState も防ぐ）。
  // 何もコンポーネントがなければ null を返し、「Components:」欄自体を表示しない。
  useEffect(() => {
    let cancelled = false;
    void resolveComponents(plugin).then((resolved) => {
      if (!cancelled) setComponents(resolved);
    });
    return () => {
      cancelled = true;
    };
  }, [plugin]);

  if (!components) {
    return (
      <Box marginTop={1}>
        <Text dimColor>Loading components...</Text>
      </Box>
    );
  }

  // Check if there are any components at all
  // コンポーネントが１件でもあるか調べる。
  const hasAny =
    components.commands.length > 0 ||
    components.agents.length > 0 ||
    components.skills.length > 0 ||
    components.hooks.length > 0 ||
    components.mcpServers.length > 0 ||
    components.outputStyles.length > 0;

  if (!hasAny) return null;

  return (
    <Box flexDirection="column" marginTop={1}>
      <Text color={theme.text.primary} bold>
        Components:
      </Text>
      {components.commands.length > 0 && (
        <Box marginLeft={2}>
          <Text dimColor>Commands: {components.commands.join(', ')}</Text>
        </Box>
      )}
      {components.agents.length > 0 && (
        <Box marginLeft={2}>
          <Text dimColor>Agents: {components.agents.join(', ')}</Text>
        </Box>
      )}
      {components.skills.length > 0 && (
        <Box marginLeft={2}>
          <Text dimColor>Skills: {components.skills.join(', ')}</Text>
        </Box>
      )}
      {components.hooks.length > 0 && (
        <Box marginLeft={2}>
          <Text dimColor>Hooks: {components.hooks.join(', ')}</Text>
        </Box>
      )}
      {components.mcpServers.length > 0 && (
        <Box marginLeft={2}>
          <Text dimColor>MCP Servers: {components.mcpServers.join(', ')}</Text>
        </Box>
      )}
      {components.outputStyles.length > 0 && (
        <Box marginLeft={2}>
          <Text dimColor>
            Output Styles: {components.outputStyles.join(', ')}
          </Text>
        </Box>
      )}
    </Box>
  );
}
