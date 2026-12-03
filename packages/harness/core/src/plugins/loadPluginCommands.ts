/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: プラグインが提供するスラッシュコマンド（`/plugin名:コマンド名`）の定義を読み込む。
// コマンドの定義元は 3 種類（優先順）: マニフェストの commands オブジェクト / 規約の commands/ ディレクトリ /
// マニフェストで追加指定されたパス。各 Markdown ファイルの YAML フロントマター（先頭の `---` で囲まれた
// メタデータ）を簡易パーサーで解析し、本文をコマンドのプロンプトとして使う。
// 主な呼び出し元:
//   - packages/harness/cli/src/services/PluginCommandLoader.ts → loadAllPluginCommands()（inline 実行コマンドの登録）
//   - packages/harness/core/src/skills/skillManager.ts → loadAllPluginCommandsAsForkSkills()（fork 実行コマンドをスキルとして登録）
// context: 'inline' は現在の会話にプロンプトを差し込んで実行、'fork' は独立したサブエージェントで実行する。

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, basename, dirname } from 'node:path';
import type { LoadedPlugin, CommandMetadata } from './types.js';
import { getLoadedPluginId } from './management/pluginDependencies.js';
import { runLogger } from '../utils/runLogger.js';
import { deriveCommandName } from '../utils/commandNamespace.js';
import type { SkillDefinition } from '@qwen-code/resource';
import { parseEffortValue } from '../utils/frontmatterParsers.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------
// 型定義

/**
 * A parsed plugin command definition ready for registration.
 *
 * 日本語
 * 登録可能な状態まで解析済みのプラグインコマンド定義。
 */
export interface PluginCommandDefinition {
  /** Slash command name (no leading slash). Prefixed with `pluginName:` for plugin commands. （スラッシュコマンド名（先頭のスラッシュなし）。プラグインコマンドでは `pluginName:` が前置される。） */
  name: string;
  /**
   * Human-friendly display label sourced from frontmatter `name:`. UI surfaces
   * render `displayName ?? name`; command lookup always uses `name`.
   *
   * 日本語
   * フロントマターの `name:` から取った、人間向けの表示ラベル。UI は `displayName ?? name` を表示し、
   * コマンドの検索（lookup）には常に `name` を使う。
   */
  displayName?: string;
  /** Description for autocomplete UI （オートコンプリート UI に出す説明文） */
  description: string;
  /** Markdown content (the command instruction/system prompt) （Markdown 本文（コマンドの指示 / システムプロンプト）） */
  content: string;
  /** Argument hint for UI （UI に出す引数のヒント） */
  argumentHint?: string;
  /** Model override （使用モデルの上書き指定） */
  model?: string;
  /** Allowed tools (query-scoped permission grant) （許可するツール（このクエリ限定の権限付与）） */
  allowedTools?: string[];
  /** Execution context: 'inline' (default) or 'fork' (isolated sub-agent). （実行コンテキスト: 'inline'（既定）または 'fork'（隔離されたサブエージェント）。） */
  context: 'fork' | 'inline';
  /** The plugin that owns this command （このコマンドを所有するプラグイン） */
  pluginName: string;
  /** Plugin source (for conflict resolution / prefixing) （プラグインの取得元（名前の衝突解決・接頭辞付けに使う）） */
  pluginSource: string;
  /** Absolute plugin root dir for branded template substitution. （ブランド付きテンプレート変数を置換するための、プラグインルートの絶対パス。） */
  pluginRoot: string;
  /** Canonical plugin id for branded plugin-data directory resolution. （ブランド付きのプラグインデータディレクトリを解決するための正式なプラグイン ID。） */
  pluginId: string;
  /** Description of when the model should invoke this command. （モデルがこのコマンドをいつ呼び出すべきかの説明。） */
  whenToUse?: string;
  /** Named argument definitions from frontmatter `arguments` field. （フロントマターの `arguments` フィールドで定義された名前付き引数。） */
  argNames?: string[];
  /** Effort level override (raw string, consumer parses). （推論の労力（effort）レベルの上書き（生の文字列。解析は利用側が行う）。） */
  effort?: string;
  /** When true, the model cannot invoke this command via SkillTool. （true の場合、モデルは SkillTool 経由でこのコマンドを呼び出せない。） */
  disableModelInvocation?: boolean;
  /** When false, command is hidden from user slash-command picker. Defaults to true. （false の場合、ユーザー向けスラッシュコマンド選択 UI に表示しない。既定は true。） */
  userInvocable?: boolean;
  /** Agent type for forked execution (e.g. 'general-purpose'). Only meaningful with context: 'fork'. （fork 実行時のエージェント種別（例: 'general-purpose'）。context: 'fork' の時のみ意味を持つ。） */
  agent?: string;
  /**
   * Absolute path to the source markdown file when this command is file-backed.
   * Undefined for manifest inline-content commands (where content was provided
   * directly in the plugin manifest rather than loaded from a file).
   *
   * 日本語
   * ファイルから読み込んだコマンドの場合、元の Markdown ファイルの絶対パス。
   * マニフェストに本文を直接書いたコマンド（ファイルから読まず、プラグインマニフェストに
   * content が直接書かれているもの）では undefined。
   */
  sourcePath?: string;
}

// ---------------------------------------------------------------------------
// YAML frontmatter parser (minimal, avoids external dependency)
// ---------------------------------------------------------------------------
// YAML フロントマターのパーサー（外部依存を避けた最小実装）

// 【補足】フロントマターから取り出す値。キー名はケバブケース（allowed-tools）とキャメルケース（allowedTools）の両方を受け付ける。
interface ParsedFrontmatter {
  name?: string;
  description?: string;
  argumentHint?: string;
  model?: string;
  allowedTools?: string[];
  context?: 'fork' | 'inline';
  whenToUse?: string;
  argNames?: string[];
  effort?: string;
  disableModelInvocation?: boolean;
  userInvocable?: boolean;
  agent?: string;
}

/**
 * Parse a boolean-ish frontmatter value.
 *
 * 日本語
 * 真偽値っぽいフロントマターの値を解析する。'true' / 'yes' / '1'（大文字小文字無視）だけが true。
 */
function parseBooleanValue(value: string): boolean {
  const lower = value.toLowerCase();
  return lower === 'true' || lower === 'yes' || lower === '1';
}

/**
 * Parse a list value from inline array `[a, b]` form. YAML block-list
 * (`- item`) form is scanned inline by each list-valued case below.
 *
 * 日本語
 * インライン配列 `[a, b]` 形式のリスト値を解析する。YAML のブロックリスト（`- item`）形式は、
 * 下のリスト値を扱う各 case の中でその場で読み取る。
 * 【補足】インライン配列でなければ null を返し、呼び出し側が別形式として解釈する。各要素の前後の引用符は除去する。
 */
function parseInlineList(value: string): string[] | null {
  if (value.startsWith('[') && value.endsWith(']')) {
    return value
      .slice(1, -1)
      .split(',')
      .map((s) => s.trim().replace(/^['"]|['"]$/g, ''))
      .filter(Boolean);
  }
  return null;
}

/**
 * Simple frontmatter parser.
 * Handles `---` delimited YAML at the start of a file.
 * Supports flat scalar values, simple string arrays, and boolean-ish values.
 *
 * 日本語
 * 簡易フロントマターパーサー。
 * ファイル先頭にある `---` で区切られた YAML を扱う。
 * 平坦なスカラー値、単純な文字列配列、真偽値っぽい値をサポートする。
 * 【補足】入れ子のオブジェクト等、本格的な YAML は扱えない。フロントマターが無い・閉じていない場合は
 * 全体を本文として返す。例:
 *   ---
 *   description: Review the code
 *   allowed-tools: [Read, Grep]
 *   ---
 *   本文...
 * 同じ意味のキーが複数書かれた場合（argument-hint と argumentHint 等）は先に出た方を採用する。
 */
function parseFrontmatter(raw: string): {
  frontmatter: ParsedFrontmatter;
  body: string;
} {
  const trimmed = raw.trimStart();
  if (!trimmed.startsWith('---')) {
    return { frontmatter: {}, body: raw };
  }

  const endIndex = trimmed.indexOf('\n---', 3);
  if (endIndex === -1) {
    return { frontmatter: {}, body: raw };
  }

  const yamlBlock = trimmed.slice(4, endIndex); // skip first "---\n" （最初の "---\n" を飛ばす）
  const body = trimmed.slice(endIndex + 4); // skip closing "---\n" （閉じの "---\n" を飛ばす）
  const frontmatter: ParsedFrontmatter = {};
  const lines = yamlBlock.split('\n');

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const stripped = lines[lineIdx].trim();
    if (!stripped || stripped.startsWith('#')) continue;

    const colonIdx = stripped.indexOf(':');
    if (colonIdx === -1) continue;

    const key = stripped.slice(0, colonIdx).trim();
    let value = stripped.slice(colonIdx + 1).trim();

    // Handle quoted strings
    // 【訳】引用符で囲まれた文字列を処理する（外側の引用符を外す）。
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }

    switch (key) {
      case 'name':
        frontmatter.name = value;
        break;
      case 'description':
        frontmatter.description = value;
        break;
      case 'argument-hint':
      case 'argumentHint':
        if (!frontmatter.argumentHint) frontmatter.argumentHint = value;
        break;
      case 'model':
        frontmatter.model = value;
        break;
      case 'context':
        if (!frontmatter.context && (value === 'fork' || value === 'inline')) {
          frontmatter.context = value;
        }
        break;
      case 'allowed-tools':
      case 'allowedTools': {
        if (frontmatter.allowedTools) break;
        const inlineArr = parseInlineList(value);
        if (inlineArr) {
          frontmatter.allowedTools = inlineArr;
        } else if (value) {
          // Comma-separated string: "Edit, Write, Bash"
          // 【訳】カンマ区切りの文字列: "Edit, Write, Bash"
          frontmatter.allowedTools = value
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);
        } else {
          // Value is empty — check for YAML list on following lines
          // 【訳】値が空 — 後続行に YAML のリストがあるか確認する。
          // 【補足】`- ` で始まる行を集め、空行・コメント以外の別の行に当たったら終了する。
          const tools: string[] = [];
          for (let i = lineIdx + 1; i < lines.length; i++) {
            const l = lines[i].trim();
            if (l.startsWith('- ')) {
              tools.push(l.slice(2).replace(/^['"]|['"]$/g, ''));
            } else if (l && !l.startsWith('#')) {
              break;
            }
          }
          if (tools.length > 0) {
            frontmatter.allowedTools = tools;
          }
        }
        break;
      }
      case 'arguments': {
        if (frontmatter.argNames) break;
        const inlineArr = parseInlineList(value);
        if (inlineArr) {
          frontmatter.argNames = inlineArr;
        } else if (value) {
          // Space-separated or comma-separated
          // 【訳】スペース区切り、またはカンマ区切り。
          frontmatter.argNames = value.includes(',')
            ? value.split(',').map((s) => s.trim()).filter(Boolean)
            : value.split(/\s+/).filter(Boolean);
        } else {
          // YAML list
          // 【訳】YAML のリスト形式。
          const args: string[] = [];
          for (let i = lineIdx + 1; i < lines.length; i++) {
            const l = lines[i].trim();
            if (l.startsWith('- ')) {
              args.push(l.slice(2).replace(/^['"]|['"]$/g, ''));
            } else if (l && !l.startsWith('#')) {
              break;
            }
          }
          if (args.length > 0) {
            frontmatter.argNames = args;
          }
        }
        break;
      }
      case 'when-to-use':
      case 'when_to_use':
      case 'whenToUse':
        if (!frontmatter.whenToUse) frontmatter.whenToUse = value;
        break;
      case 'effort':
        if (value) frontmatter.effort = value;
        break;
      case 'disable-model-invocation':
      case 'disableModelInvocation':
        if (frontmatter.disableModelInvocation === undefined) {
          frontmatter.disableModelInvocation = parseBooleanValue(value);
        }
        break;
      case 'user-invocable':
      case 'userInvocable':
        if (frontmatter.userInvocable === undefined) {
          frontmatter.userInvocable = parseBooleanValue(value);
        }
        break;
      case 'agent':
        if (value) frontmatter.agent = value;
        break;
      default:
        break;
    }
  }

  return { frontmatter, body };
}

// ---------------------------------------------------------------------------
// Directory scanning
// ---------------------------------------------------------------------------
// ディレクトリ走査

/**
 * Recursively finds all .md files in a directory.
 *
 * 日本語
 * ディレクトリ内のすべての .md ファイルを再帰的に探す。
 * 【補足】`rootDir` は再帰呼び出しで引き回すだけで、現状の判定には使っていない。
 */
function findMarkdownFiles(dir: string, rootDir?: string): string[] {
  const root = rootDir ?? dir;
  const results: string[] = [];

  if (!existsSync(dir)) return results;

  const entries = readdirSync(dir);
  for (const entry of entries) {
    const full = join(dir, entry);
    try {
      const stat = statSync(full);
      if (stat.isDirectory()) {
        results.push(...findMarkdownFiles(full, root));
      } else if (entry.endsWith('.md')) {
        results.push(full);
      }
    } catch {
      // Skip unreadable entries （読めないエントリはスキップする）
    }
  }
  return results;
}

/**
 * Returns true when the basename matches `SKILL.md` (case-insensitive).
 *
 * 日本語
 * ファイル名が `SKILL.md`（大文字小文字無視）と一致すれば true を返す。
 */
function isPluginSkillFile(filePath: string): boolean {
  return /^skill\.md$/i.test(basename(filePath));
}

// 【補足】同じディレクトリに SKILL.md があれば、そのディレクトリは「1 つのスキル形式コマンド」とみなし、
// SKILL.md だけを残して他の .md（参考資料など）をコマンドとして扱わない。SKILL.md が無いディレクトリでは全 .md を残す。
// 例: commands/deploy/SKILL.md + commands/deploy/notes.md → SKILL.md のみ
function transformPluginSkillFiles(files: string[]): string[] {
  const byDir = new Map<string, string[]>();
  for (const f of files) {
    const dir = dirname(f);
    let bucket = byDir.get(dir);
    if (!bucket) {
      bucket = [];
      byDir.set(dir, bucket);
    }
    bucket.push(f);
  }

  const out: string[] = [];
  for (const [, dirFiles] of byDir) {
    const skill = dirFiles.find(isPluginSkillFile);
    if (skill) {
      out.push(skill);
    } else {
      out.push(...dirFiles);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------
// 公開 API（外部から呼ばれる関数）

/**
 * Loads all command definitions from a single plugin.
 *
 * Sources (in order of precedence for name conflicts):
 * 1. commandsMetadata from manifest (object-mapping format)
 * 2. commandsPath (conventional commands/ directory)
 * 3. commandsPaths (additional paths declared in manifest)
 *
 * 日本語
 * 1 つのプラグインからすべてのコマンド定義を読み込む。
 *
 * 定義元（名前が衝突した時の優先順）:
 * 1. マニフェストの commandsMetadata（オブジェクトマッピング形式）
 * 2. commandsPath（規約上の commands/ ディレクトリ）
 * 3. commandsPaths（マニフェストで宣言された追加パス）
 * 【補足】seenNames に登録済みの名前と衝突した後続の定義は、警告を出して捨てる（先勝ち）。
 */
export function loadPluginCommands(
  plugin: LoadedPlugin,
): PluginCommandDefinition[] {
  const commands: PluginCommandDefinition[] = [];
  const seenNames = new Set<string>();

  // 1. Object-mapping commands from manifest (highest priority)
  // 【訳】1. マニフェストのオブジェクトマッピング形式のコマンド（最優先）
  if (plugin.commandsMetadata) {
    for (const [name, meta] of Object.entries(plugin.commandsMetadata)) {
      const def = loadCommandFromMetadata(name, meta, plugin, seenNames);
      if (def) {
        commands.push(def);
        seenNames.add(def.name);
      }
    }
  }

  // 2. Conventional commands/ directory
  // 【訳】2. 規約上の commands/ ディレクトリ
  if (plugin.commandsPath) {
    const defs = loadCommandsFromDirectory(plugin.commandsPath, plugin);
    for (const def of defs) {
      if (seenNames.has(def.name)) {
        runLogger.warn(
          `[plugin ${plugin.name}] command '${def.name}' collides with a higher-priority definition; skipping duplicate`,
        );
        continue;
      }
      commands.push(def);
      seenNames.add(def.name);
    }
  }

  // 3. Additional paths from manifest
  // 【訳】3. マニフェストで指定された追加パス
  if (plugin.commandsPaths) {
    for (const cmdPath of plugin.commandsPaths) {
      // commandsPaths are already absolute (resolveManifestPaths uses
      // path.resolve). Do not re-join with plugin.path.
      // 【訳】commandsPaths はすでに絶対パス（resolveManifestPaths が path.resolve を使う）。
      // plugin.path と再結合しないこと。
      const fullPath = cmdPath;
      if (!existsSync(fullPath)) continue;

      const stat = statSync(fullPath);
      if (stat.isDirectory()) {
        const defs = loadCommandsFromDirectory(fullPath, plugin);
        for (const def of defs) {
          if (seenNames.has(def.name)) {
            runLogger.warn(
              `[plugin ${plugin.name}] command '${def.name}' from ${fullPath} collides with a higher-priority definition; skipping duplicate`,
            );
            continue;
          }
          commands.push(def);
          seenNames.add(def.name);
        }
      } else if (fullPath.endsWith('.md')) {
        // Single-file commandsPaths have no enclosing commands directory, so
        // there is no namespace to derive — only the bare basename.
        // 【訳】単一ファイルの commandsPaths には囲む commands ディレクトリが無いので、
        // 導出すべき名前空間（namespace）も無い — ファイル名（拡張子なし）だけを使う。
        const leaf = basename(fullPath, '.md');
        if (!leaf) continue;
        const identity = `${plugin.name}:${leaf}`;
        const def = loadCommandFromFile(fullPath, identity, leaf, plugin);
        if (!def) continue;
        if (seenNames.has(def.name)) {
          runLogger.warn(
            `[plugin ${plugin.name}] command '${def.name}' from ${fullPath} collides with a higher-priority definition; skipping duplicate`,
          );
          continue;
        }
        commands.push(def);
        seenNames.add(def.name);
      }
    }
  }

  return commands;
}

/**
 * Memoizes `loadPluginCommands` results per plugin object so repeated calls
 * (e.g. one from `SkillManager.discoverSkills` for fork commands and one from
 * `PluginCommandLoader.loadCommands` for inline commands) reuse the same
 * filesystem walk and YAML parse work instead of re-reading every command
 * file twice during startup.
 *
 * Cache is invalidated naturally — when the plugin set is reloaded the old
 * `LoadedPlugin` objects get garbage-collected and their cache entries
 * disappear with them.
 *
 * 日本語
 * プラグインオブジェクトごとに `loadPluginCommands` の結果をメモ化（memoize）する。
 * 繰り返しの呼び出し（例: fork コマンド用の `SkillManager.discoverSkills` からと、
 * inline コマンド用の `PluginCommandLoader.loadCommands` からの 2 回）で同じファイルシステム走査と
 * YAML 解析の結果を再利用し、起動時にコマンドファイルを 2 回読むのを避ける。
 *
 * キャッシュは自然に無効化される — プラグイン集合が再読み込みされると古い `LoadedPlugin`
 * オブジェクトがガベージコレクションされ、そのキャッシュエントリも一緒に消える。
 * 【補足】WeakMap はキーを弱参照で持つ Map（Java の WeakHashMap に相当）。キーのオブジェクトが
 * 他から参照されなくなれば、エントリごと GC される。明示的なクリア処理が不要になる。
 */
const PLUGIN_COMMANDS_CACHE = new WeakMap<
  LoadedPlugin,
  PluginCommandDefinition[]
>();

function loadPluginCommandsCached(
  plugin: LoadedPlugin,
): PluginCommandDefinition[] {
  const cached = PLUGIN_COMMANDS_CACHE.get(plugin);
  if (cached) return cached;
  const fresh = loadPluginCommands(plugin);
  PLUGIN_COMMANDS_CACHE.set(plugin, fresh);
  return fresh;
}

/**
 * Loads commands from all enabled plugins.
 *
 * 日本語
 * 有効なすべてのプラグインからコマンドを読み込む。
 * 【補足】`enabled === false` のプラグインだけ除外する（undefined は有効扱い）。
 */
export function loadAllPluginCommands(
  plugins: LoadedPlugin[],
): PluginCommandDefinition[] {
  const commands: PluginCommandDefinition[] = [];
  for (const plugin of plugins) {
    if (plugin.enabled === false) continue;
    commands.push(...loadPluginCommandsCached(plugin));
  }
  return commands;
}

/**
 * Converts a fork-context plugin command into a `SkillDefinition` so it can
 * be registered with `SkillManager` and surfaced via `SkillCommandLoader`.
 *
 * `context: 'inline'` commands are NOT converted — they remain on the
 * lightweight `PluginCommandLoader` pipeline. Fork commands use the plugin
 * root as their skill-relative base, while manifest inline-content commands
 * retain a synthetic `location` for source reporting.
 *
 * 日本語
 * fork コンテキストのプラグインコマンドを `SkillDefinition` に変換し、`SkillManager` に登録して
 * `SkillCommandLoader` 経由で表示できるようにする。
 *
 * `context: 'inline'` のコマンドは変換しない — それらは軽量な `PluginCommandLoader` の経路に残る。
 * fork コマンドはプラグインルートをスキル相対パスの基準として使い、マニフェストに本文を直接書いた
 * コマンドは、出所表示用に合成した `location` を持つ。
 * 【補足】`...(cond ? {} : { resourceLocation: ... })` は条件付きでプロパティを追加するスプレッド構文。
 * ファイル実体の無いインラインコマンドだけ空の resourceLocation を付ける。
 */
function pluginCommandToSkill(
  cmd: PluginCommandDefinition,
): SkillDefinition {
  const parsedEffort =
    cmd.effort !== undefined ? parseEffortValue(cmd.effort) : undefined;
  return {
    name: cmd.name,
    displayName: cmd.displayName,
    description: cmd.description,
    body: cmd.content,
    location: cmd.sourcePath ?? join(cmd.pluginRoot, 'commands', '__inline__'),
    skillRoot: cmd.pluginRoot,
    ...(cmd.sourcePath
      ? {}
      : {
        resourceLocation: Object.freeze({
          base: '',
          relativePath: '',
          softlink: '' as const,
        }),
      }),
    source: 'plugin',
    pluginName: cmd.pluginName,
    pluginPath: cmd.pluginRoot,
    pluginId: cmd.pluginId,
    model: cmd.model,
    allowedTools: cmd.allowedTools?.length ? cmd.allowedTools : undefined,
    whenToUse: cmd.whenToUse,
    argumentHint: cmd.argumentHint,
    arguments: cmd.argNames?.length
      ? cmd.argNames.map((name) => ({ name }))
      : undefined,
    disableModelInvocation: cmd.disableModelInvocation,
    userInvocable: cmd.userInvocable,
    effort: parsedEffort,
    context: 'fork',
    agent: cmd.agent,
    hasUserSpecifiedDescription: true,
    kind: 'plugin-command',
  };
}

/**
 * Loads all fork-context plugin commands and converts them into
 * `SkillDefinition` records for `SkillManager` registration. Inline plugin
 * commands are filtered out — those continue to be handled directly by
 * `PluginCommandLoader`.
 *
 * 日本語
 * fork コンテキストのプラグインコマンドをすべて読み込み、`SkillManager` 登録用の `SkillDefinition`
 * に変換する。inline のプラグインコマンドは除外する — それらは引き続き `PluginCommandLoader` が直接扱う。
 * 【補足】呼び出し元: packages/harness/core/src/skills/skillManager.ts。
 */
export function loadAllPluginCommandsAsForkSkills(
  plugins: LoadedPlugin[],
): SkillDefinition[] {
  return loadAllPluginCommands(plugins)
    .filter((cmd) => cmd.context === 'fork')
    .map(pluginCommandToSkill);
}

// ---------------------------------------------------------------------------
// Internal loaders
// ---------------------------------------------------------------------------
// 内部ローダー

// 【補足】ディレクトリ内の .md からコマンド定義を作る。コマンド名は deriveCommandName（utils/commandNamespace.ts）が
// サブディレクトリを名前空間として導出する（例: commands/git/commit.md → "plugin名:git:commit"。名前空間は `:` で連結される）。
function loadCommandsFromDirectory(
  dir: string,
  plugin: LoadedPlugin,
): PluginCommandDefinition[] {
  const allFiles = findMarkdownFiles(dir);
  const files = transformPluginSkillFiles(allFiles);
  const commands: PluginCommandDefinition[] = [];

  for (const file of files) {
    const derived = deriveCommandName({
      filePath: file,
      baseDir: dir,
      isSkillFile: isPluginSkillFile(file),
      pluginName: plugin.name,
    });
    if (!derived) {
      runLogger.warn(
        `[plugin ${plugin.name}] cannot derive command name for ${file}; skipping`,
      );
      continue;
    }
    const def = loadCommandFromFile(
      file,
      derived.identity,
      derived.displayBase,
      plugin,
    );
    if (def) {
      commands.push(def);
    }
  }

  return commands;
}

// 【補足】1 つの Markdown ファイルを読み、フロントマターと本文からコマンド定義を作る。
// 表示名は フロントマターの name → displayBase（識別名と異なる場合）→ なし、の順で決める。
// 読み込み・解析に失敗したら null（そのコマンドだけ無視し、他のコマンドの読み込みは続ける）。
function loadCommandFromFile(
  filePath: string,
  identity: string,
  displayBase: string,
  plugin: LoadedPlugin,
): PluginCommandDefinition | null {
  try {
    const raw = readFileSync(filePath, 'utf-8');
    const { frontmatter, body } = parseFrontmatter(raw);

    if (!identity) return null;

    const frontmatterDisplayName = frontmatter.name?.trim();
    const displayName =
      frontmatterDisplayName && frontmatterDisplayName.length > 0
        ? frontmatterDisplayName
        : displayBase !== identity
          ? displayBase
          : undefined;

    const ctx = frontmatter.context ?? 'inline';

    return {
      name: identity,
      ...(displayName ? { displayName } : {}),
      description:
        frontmatter.description ?? `${plugin.name} command: ${displayBase}`,
      content: body.trim(),
      argumentHint: frontmatter.argumentHint,
      model: frontmatter.model,
      allowedTools: frontmatter.allowedTools,
      context: ctx,
      pluginName: plugin.name,
      pluginSource: plugin.source,
      pluginRoot: plugin.path,
      pluginId: getLoadedPluginId(plugin),
      whenToUse: frontmatter.whenToUse,
      argNames: frontmatter.argNames,
      effort: frontmatter.effort,
      disableModelInvocation: frontmatter.disableModelInvocation,
      userInvocable: frontmatter.userInvocable,
      agent: frontmatter.agent,
      sourcePath: filePath,
    };
  } catch {
    return null;
  }
}

// 【補足】マニフェストの commands オブジェクト（{ "コマンド名": { content | source, description, ... } }）から
// コマンド定義を作る。本文はマニフェストに直接書かれた content か、source で指定されたファイルから読む。
function loadCommandFromMetadata(
  name: string,
  meta: CommandMetadata,
  plugin: LoadedPlugin,
  seenNames: Set<string>,
): PluginCommandDefinition | null {
  let content: string;
  let fileFrontmatter: ParsedFrontmatter = {};
  let fullPath: string | undefined;

  if (meta.content) {
    content = meta.content;
  } else if (meta.source) {
    fullPath = join(plugin.path, meta.source);
    try {
      const raw = readFileSync(fullPath, 'utf-8');
      const parsed = parseFrontmatter(raw);
      content = parsed.body.trim();
      fileFrontmatter = parsed.frontmatter;
    } catch {
      return null;
    }
  } else {
    return null;
  }

  const commandName = `${plugin.name}:${name}`;

  // Skip duplicate manifest keys (real same-key collisions; no sanitization
  // collapse anymore since we no longer rewrite characters).
  // 【訳】重複したマニフェストキーをスキップする（実際に同じキーが衝突した場合。文字を書き換えない
  // ようになったので、サニタイズによって別名が同じ名前に潰れることはもう無い）。
  if (seenNames.has(commandName)) {
    runLogger.warn(
      `[plugin ${plugin.name}] manifest key '${name}' collides with existing '${commandName}'; skipping`,
    );
    return null;
  }

  // Manifest metadata fields override file frontmatter; default to 'inline'
  // 【訳】マニフェストのメタデータはファイルのフロントマターより優先する。既定は 'inline'。
  // 【補足】whenToUse / disableModelInvocation / userInvocable はフロントマターからしか取らない。
  const ctx: 'fork' | 'inline' =
    meta.context ?? fileFrontmatter.context ?? 'inline';

  return {
    name: commandName,
    description: meta.description ?? fileFrontmatter.description ?? `${plugin.name} command: ${name}`,
    content: content.trim(),
    argumentHint: meta.argumentHint ?? fileFrontmatter.argumentHint,
    model: meta.model ?? fileFrontmatter.model,
    allowedTools: meta.allowedTools ?? fileFrontmatter.allowedTools,
    context: ctx,
    pluginName: plugin.name,
    pluginSource: plugin.source,
    pluginRoot: plugin.path,
    pluginId: getLoadedPluginId(plugin),
    whenToUse: fileFrontmatter.whenToUse,
    argNames: meta.arguments ?? fileFrontmatter.argNames,
    effort: meta.effort ?? fileFrontmatter.effort,
    disableModelInvocation: fileFrontmatter.disableModelInvocation,
    userInvocable: fileFrontmatter.userInvocable,
    agent: meta.agent ?? fileFrontmatter.agent,
    ...(fullPath ? { sourcePath: fullPath } : {}),
  };
}
