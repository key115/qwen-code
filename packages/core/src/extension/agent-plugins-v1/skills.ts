/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { SkillConfig } from '../../skills/types.js';
import { createDebugLogger } from '../../utils/debugLogger.js';
import { normalizeContent } from '../../utils/textUtils.js';
import { isNodeError } from '../../utils/errors.js';
import { parse as parseYaml } from '../../utils/yaml-parser.js';
import { resolveContainedExistingPath } from './paths.js';

// 【補足】このファイルの役割: Agent Plugins v1 形式のプラグインに含まれるスキル
// （`<pluginRoot>/skills/<スキル名>/SKILL.md`）を探索し、Agent Skills 仕様に従って検証・パースして
// SkillConfig に変換する。
// 呼び出し元: packages/core/src/extension/extensionManager.ts（loadAgentPluginSkills）、
// packages/core/src/skills/turn-skill-snapshot.ts（parseAgentPluginSkill で SKILL.md を再パース）。
const debugLogger = createDebugLogger('AGENT_PLUGINS_V1');

// 【補足】skills/ 直下の各ディレクトリを走査して SkillConfig の配列を返す。例外は外へ投げない。
//   - skills/ が無い（ENOENT）→ 空配列（スキルなしのプラグインとして正常扱い）。
//   - skills/ がルート外を指す・読めない等 → onError を呼び、全スキルを無効化して空配列。
//   - 個々のスキルの失敗 → onError を呼び、そのスキルだけスキップして他は続行。
// onError は「スキルが本当に無いのか、検出に失敗したのか」を呼び出し側
// （extensionManager.ts の skillsDiscoveryHasErrors フラグ）で区別するためのコールバック。
// `onError?.(error)` はオプショナルチェーン呼び出しで、onError が undefined なら何もしない。
export async function loadAgentPluginSkills(
  pluginRoot: string,
  onError?: (error: unknown) => void,
): Promise<SkillConfig[]> {
  const skillsPath = path.join(pluginRoot, 'skills');
  let resolvedSkillsPath: string;
  try {
    resolvedSkillsPath = resolveContainedExistingPath(pluginRoot, skillsPath);
    if (!fs.statSync(resolvedSkillsPath).isDirectory()) {
      debugLogger.warn('Agent Plugins skills path is not a directory.');
      return [];
    }
  } catch (error) {
    if (isNodeError(error) && error.code === 'ENOENT') return [];
    onError?.(error);
    debugLogger.warn(
      `Disabling Agent Plugins skills: ${error instanceof Error ? error.message : String(error)}`,
    );
    return [];
  }

  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(resolvedSkillsPath, {
      withFileTypes: true,
    });
  } catch (error) {
    if (!(isNodeError(error) && error.code === 'ENOENT')) onError?.(error);
    debugLogger.warn(
      `Disabling Agent Plugins skills: ${error instanceof Error ? error.message : String(error)}`,
    );
    return [];
  }
  const skills: SkillConfig[] = [];
  // 【補足】各エントリについて、スキルディレクトリと SKILL.md の両方がプラグインルート内に
  // 収まっているか（シンボリックリンクでの脱出がないか）を確認してから読み込む。
  // ディレクトリでない/SKILL.md が通常ファイルでないエントリは黙ってスキップする。
  for (const entry of entries) {
    const skillDir = path.join(resolvedSkillsPath, entry.name);
    try {
      const resolvedSkillDir = resolveContainedExistingPath(
        pluginRoot,
        skillDir,
      );
      if (!fs.statSync(resolvedSkillDir).isDirectory()) continue;
      const skillManifest = path.join(resolvedSkillDir, 'SKILL.md');
      const resolvedManifest = resolveContainedExistingPath(
        pluginRoot,
        skillManifest,
      );
      if (!fs.statSync(resolvedManifest).isFile()) continue;
      const content = await fs.promises.readFile(resolvedManifest, 'utf8');
      skills.push(parseAgentPluginSkill(content, resolvedManifest, entry.name));
    } catch (error) {
      if (!(isNodeError(error) && error.code === 'ENOENT')) onError?.(error);
      debugLogger.warn(
        `Skipping Agent Plugins skill "${entry.name}": ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return skills;
}

// 【補足】SKILL.md の内容をパースして SkillConfig を作る。不正なら Error を投げる。
// 手順:
//   1. normalizeContent で改行コード等を正規化し、先頭の `---` 〜 `---` で囲まれた
//      YAML フロントマター（frontmatter）と本文を正規表現で分離する。
//   2. name: 64 文字以下・英小文字/数字/'-'・先頭末尾は英数字・'--' 不可。
//      さらに親ディレクトリ名と一致する必要がある（directoryName は既定で SKILL.md の親ディレクトリ名）。
//   3. description: 1〜1024 文字。license / compatibility / metadata / allowed-tools は型と長さを検証。
//   4. level: 'extension'、extensionSkillFormat: 'agent-plugins-v1' を付けて返す。
// 文字数は Array.from で数えるため、サロゲートペア（絵文字など）も 1 文字として扱われる
// （`string.length` は UTF-16 コード単位数なので 2 になる）。
export function parseAgentPluginSkill(
  content: string,
  filePath: string,
  directoryName = path.basename(path.dirname(filePath)),
): SkillConfig {
  const normalized = normalizeContent(content);
  const match = normalized.match(/^---\n([\s\S]*?)\n---(?:\n|$)([\s\S]*)$/);
  if (!match) throw new Error('Missing YAML frontmatter.');
  const frontmatter = parseYaml(match[1]) as unknown;
  if (!isRecord(frontmatter)) throw new Error('Frontmatter must be an object.');

  const name = frontmatter['name'];
  if (
    typeof name !== 'string' ||
    countCharacters(name) > 64 ||
    !/^(?!.*--)[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(name)
  ) {
    throw new Error('Invalid Agent Skills name.');
  }
  if (name !== directoryName) {
    throw new Error('Agent Skills name must match its parent directory.');
  }

  const description = frontmatter['description'];
  if (
    typeof description !== 'string' ||
    description.length === 0 ||
    countCharacters(description) > 1024
  ) {
    throw new Error('Agent Skills description must be 1-1024 characters.');
  }
  validateOptionalString(frontmatter, 'license');
  validateCompatibility(frontmatter['compatibility']);
  validateMetadata(frontmatter['metadata']);
  validateAllowedTools(frontmatter['allowed-tools']);

  return {
    name,
    description,
    filePath,
    skillRoot: path.dirname(filePath),
    body: match[2].trim(),
    level: 'extension',
    extensionSkillFormat: 'agent-plugins-v1',
  };
}

function validateOptionalString(
  frontmatter: Record<string, unknown>,
  field: string,
): void {
  if (
    frontmatter[field] !== undefined &&
    typeof frontmatter[field] !== 'string'
  ) {
    throw new Error(`Agent Skills ${field} must be a string.`);
  }
}

function validateCompatibility(value: unknown): void {
  if (value === undefined) return;
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    countCharacters(value) > 500
  ) {
    throw new Error(
      'Agent Skills compatibility must be a 1-500 character string.',
    );
  }
}

function validateMetadata(value: unknown): void {
  if (value === undefined) return;
  if (
    !isRecord(value) ||
    Object.values(value).some((entry) => typeof entry !== 'string')
  ) {
    throw new Error('Agent Skills metadata values must be strings.');
  }
}

function validateAllowedTools(value: unknown): void {
  if (value !== undefined && typeof value !== 'string') {
    throw new Error('Agent Skills allowed-tools must be a string.');
  }
}

// 【補足】コードポイント単位の文字数（Array.from は文字列をコードポイントごとに分割する）。
function countCharacters(value: string): number {
  return Array.from(value).length;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
