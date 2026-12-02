/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 拡張機能（extension）を「Managed パッケージ」に変換・検証する中核処理。
// Managed パッケージとは、サーバー（qwen serve のホスト環境）側で安全に配布・実行できるよう、
// 拡張機能を正規化した tar.gz と、その中身（Skill / コマンド / エージェント / コンテキスト /
// MCP サーバー / フック / 設定）の一覧（contributions）を指す。
// 主な関数:
// - compileManagedExtensionPackage(): 展開済みディレクトリを読み、互換性を検証して contributions を作る。
//   呼び出し元: packages/cli/src/serve/managed-context-worker.ts、managed-package-import.ts。
// - prepareManagedExtensionPackage(): git / npm / GitHub Release / アーカイブ / ローカルから取得し、
//   秘密ファイルを除去して package.tar.gz を作り SHA-256 ダイジェストを計算する。
//   呼び出し元: packages/cli/src/serve/routes/managed-package-preparation.ts、managed-package-import.ts。
// 非互換な要素はすべて ManagedPackageCompatibilityError（理由の配列付き）で拒否する方針。

import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { parse as parseToml } from '@iarna/toml';
import * as tar from 'tar';
import {
  parseMarkdownCommand,
  MarkdownCommandDefSchema,
} from '../utils/markdown-command.js';
import {
  ManagedSkillCompatibilityError,
  parseManagedSkillContent,
} from './managed-skill-content.js';
import { qualifySkillName } from '../skills/types.js';
import { resolveBuiltinToolName } from '../tools/tool-names.js';
import {
  convertClaudeToQwenConfig,
  type ClaudePluginConfig,
} from './claude-converter.js';
import { convertGeminiToQwenConfig } from './gemini-converter.js';
import {
  cloneFromGit,
  downloadFromArchiveUrl,
  downloadFromGitHubRelease,
  extractArchiveFile,
} from './github.js';
import { downloadFromNpmRegistry } from './npm.js';
import {
  MAX_ARCHIVE_ENTRIES,
  MAX_ARCHIVE_EXPANDED_BYTES,
} from './archive-safety.js';
import type { ExtensionInstallMetadata } from '../config/config.js';
import { parseManagedMcpRecipe } from './managed-mcp-recipe.js';

// 【補足】コンパイラ（このファイルの変換ロジック）のバージョン。マニフェストに記録され、
// managed-package-import.ts で取り込み時に一致を検証する。変換仕様を変えたら上げる想定【推測】。
export const MANAGED_PACKAGE_COMPILER_VERSION = 1;
// 【補足】圧縮後アーカイブの最大サイズ（100 MiB）。
export const MANAGED_PACKAGE_MAX_ARCHIVE_BYTES = 100 * 1024 * 1024;
// 【補足】パッケージが提供しうるコンポーネント種別。文字列リテラルのユニオン型で、
// Java の enum に近いが実体はただの文字列（実行時にはクラスやオブジェクトは生成されない）。
export type ManagedPackageComponent =
  | 'skills'
  | 'commands'
  | 'agents'
  | 'context'
  | 'mcp'
  | 'hooks'
  | 'settings';
// 【補足】パッケージの対象プラットフォーム。Managed 実行環境は Linux / macOS のみ。
// arch が 'any' ならアーキテクチャ非依存（ネイティブバイナリを含まない）パッケージ。
export interface ManagedPackageTarget {
  platform: 'linux' | 'darwin';
  arch: 'arm64' | 'x64' | 'any';
}
// 【補足】パッケージのマニフェスト。`schemaVersion: 1` のようにリテラル型を指定すると、
// その値（1）以外は型エラーになる。sourceType / sourceRevision は取得元（git 等）とそのリビジョン。
export interface ManagedPackageManifest {
  schemaVersion: 1;
  compilerVersion: 1;
  name: string;
  version: string;
  target: ManagedPackageTarget;
  components: ManagedPackageComponent[];
  sourceType?: string;
  sourceRevision?: string;
}
// 【補足】Skill 1 件。model_invocable はモデルが自動で呼び出せるか、user_invocable は
// ユーザーが /コマンドで呼び出せるか。assetDirectory は SKILL.md のあるディレクトリ（パッケージ内相対）。
export interface ManagedPackageSkill {
  name: string;
  description: string;
  body: string;
  assetDirectory: string;
  model_invocable: boolean;
  user_invocable: boolean;
}
export interface ManagedPackageCommand {
  name: string;
  description: string;
  prompt: string;
  argumentHint?: string;
  modelInvocable: boolean;
}
export interface ManagedPackageAgent {
  name: string;
  description: string;
  systemPrompt: string;
  tools?: string[];
  disallowedTools?: string[];
  model?: string;
}
// 【補足】パッケージが実行環境に「寄与（contribute）」する要素の一覧。
// context は QWEN.md 等のコンテキストファイル、settings はユーザーが値を入れる環境変数の定義。
// mcpServers / hooks は検証済みだが形が多様なので Record<string, unknown>（任意キーのオブジェクト）で持つ。
export interface ManagedPackageContributions {
  skills: ManagedPackageSkill[];
  commands: ManagedPackageCommand[];
  agents: ManagedPackageAgent[];
  context: Array<{ path: string; body: string }>;
  mcpServers: Record<string, unknown>;
  hooks: Record<string, unknown>;
  settings: Array<{ name: string; envVar: string; sensitive?: boolean }>;
}
export interface CompiledManagedPackage {
  manifest: ManagedPackageManifest;
  contributions: ManagedPackageContributions;
}
// 【補足】パッケージが Managed 環境と非互換なときの例外。reasons に理由を複数保持する。
// `constructor(readonly reasons ...)` は TypeScript のパラメータプロパティ構文で、
// 引数を同名の読み取り専用フィールドとして自動的に宣言・代入する（Java なら明示的な代入が必要）。
// 呼び出し元（managed-package-preparation.ts 等）は instanceof で判別し、クライアントエラーとして返す。
export class ManagedPackageCompatibilityError extends Error {
  constructor(readonly reasons: readonly string[]) {
    super(`Managed extension package is incompatible: ${reasons.join(', ')}`);
    this.name = 'ManagedPackageCompatibilityError';
  }
}

// 【補足】値が「配列でないプレーンなオブジェクト」であることを確認する検証ヘルパー。
// JSON 由来の unknown 型を安全に Record<string, unknown> として扱えるようにする。
function object(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new ManagedPackageCompatibilityError([`${field}: invalid object`]);
  return value as Record<string, unknown>;
}

// 【補足】空白だけでない文字列で、UTF-8 バイト長が maxBytes 以下であることを確認する。
// 文字数ではなく Buffer.byteLength（バイト数）で測る点に注意（日本語は 1 文字 3 バイト程度）。
function text(value: unknown, field: string, maxBytes = 512 * 1024): string {
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    Buffer.byteLength(value) > maxBytes
  )
    throw new ManagedPackageCompatibilityError([`${field}: invalid text`]);
  return value;
}

// 【補足】パッケージ内の相対パスを正規化・検証する（パストラバーサル対策）。
// 先頭の `./` を除いた上で、次のいずれかなら拒否する:
// 空文字、バックスラッシュ（Windows 区切り）、`:`（ドライブ名や URI）、NUL 文字、絶対パス、
// 空セグメント（`a//b`）、`.` や `..` のセグメント。これによりパッケージのルート外を指せなくなる。
export function managedPackageRelativePath(value: string): string {
  const normalized = value.replace(/^\.\//, '');
  if (
    !normalized ||
    normalized.includes('\\') ||
    normalized.includes(':') ||
    normalized.includes('\0') ||
    normalized.startsWith('/') ||
    normalized.split('/').some((part) => !part || part === '.' || part === '..')
  )
    throw new ManagedPackageCompatibilityError([
      'package resource path escapes its root',
    ]);
  return normalized;
}

// 【補足】Markdown の先頭にある YAML フロントマター（metadata）と本文（body）を分ける。
function frontmatter(content: string): {
  metadata: Record<string, unknown>;
  body: string;
} {
  const parsed = parseMarkdownCommand(content);
  return { metadata: parsed.frontmatter ?? {}, body: parsed.prompt };
}

// 【補足】「実質的に値が設定されているか」を判定する。undefined/null/false/空文字/空配列/
// 空オブジェクトは「未設定」とみなす。rejectFields() で、空の項目までは拒否しないために使う。
function hasValue(value: unknown): boolean {
  return (
    value !== undefined &&
    value !== null &&
    value !== false &&
    value !== '' &&
    (!Array.isArray(value) || value.length > 0) &&
    (typeof value !== 'object' ||
      Array.isArray(value) ||
      Object.keys(value).length > 0)
  );
}

// 【補足】Managed 環境で非対応の項目（fields）が value に設定されていれば、
// 該当項目をすべて理由に並べて ManagedPackageCompatibilityError を投げる。
function rejectFields(
  value: Record<string, unknown>,
  fields: readonly string[],
  source: string,
): void {
  const reasons = fields
    .filter((key) => hasValue(value[key]))
    .map((key) => `${source}.${key}: unsupported`);
  if (reasons.length) throw new ManagedPackageCompatibilityError(reasons);
}

// 【補足】パッケージに含めてはいけない（または取り込み時に除去する）ファイル名。
// git メタデータ、.env、ユーザーごとの拡張設定値・Git 認証情報・インストール記録など、
// 秘密情報やローカル固有の状態を含むもの。`.env.*`（.env.local 等）は別途 startsWith で判定する。
const PRIVATE_FILES = new Set([
  '.git',
  '.env',
  '.qwen-extension-settings.json',
  '.qwen-extension-git-credentials.json',
  '.qwen-extension-install.json',
]);

// 【補足】root 配下のファイルを再帰的に列挙し、パッケージ内相対パス（`/` 区切り）の配列を返す。
// - 名前順にソートして走査するので、結果は決定的（同じ内容なら同じ順序）になる。
// - excludePrivate=true なら PRIVATE_FILES と `.env.*` を読み飛ばす（ローカルディレクトリのコピー時に使用）。
// - シンボリックリンクや特殊ファイル（デバイス等）は拒否する（ルート外参照を防ぐため）。
// - ファイル数・合計サイズが archive-safety.ts の上限を超えたら拒否する（巨大パッケージ対策）。
// 呼び出し元: このファイルの compileManagedExtensionPackage() / prepareManagedExtensionPackage()、
// managed-package-import.ts。
export async function listManagedPackageFiles(
  root: string,
  excludePrivate = false,
): Promise<string[]> {
  const files: string[] = [];
  let total = 0;
  // 【補足】ディレクトリを再帰的にたどる内部関数（アロー関数をローカル変数に代入している）。
  const visit = async (relative: string): Promise<void> => {
    const entries = await fs.readdir(path.join(root, relative), {
      withFileTypes: true,
    });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (
        excludePrivate &&
        (PRIVATE_FILES.has(entry.name) || entry.name.startsWith('.env.'))
      )
        continue;
      const name = relative ? `${relative}/${entry.name}` : entry.name;
      managedPackageRelativePath(name);
      if (entry.isSymbolicLink() || (!entry.isDirectory() && !entry.isFile()))
        throw new ManagedPackageCompatibilityError([
          `${name}: unsupported resource type`,
        ]);
      if (entry.isDirectory()) await visit(name);
      else {
        total += (await fs.lstat(path.join(root, name))).size;
        files.push(name);
        if (
          files.length > MAX_ARCHIVE_ENTRIES ||
          total > MAX_ARCHIVE_EXPANDED_BYTES
        )
          throw new ManagedPackageCompatibilityError([
            'package resource limit exceeded',
          ]);
      }
    }
  };
  await visit('');
  return files;
}

// 【補足】パッケージ内のテキストファイルを読む。通常ファイルで 1 MiB 以下のものに限る。
// TextDecoder の fatal: true により、不正な UTF-8 バイト列なら例外になる（文字化けを黙認しない）。
async function readText(root: string, relative: string): Promise<string> {
  const file = managedPackageRelativePath(relative);
  const info = await fs.lstat(path.join(root, file));
  if (!info.isFile() || info.isSymbolicLink() || info.size > 1024 * 1024)
    throw new ManagedPackageCompatibilityError([
      `${file}: invalid text resource`,
    ]);
  return new TextDecoder('utf-8', { fatal: true }).decode(
    await fs.readFile(path.join(root, file)),
  );
}

// 【補足】JSON ファイルを読み、プレーンオブジェクトであることを検証して返す。
async function readObject(
  root: string,
  relative: string,
): Promise<Record<string, unknown>> {
  return object(JSON.parse(await readText(root, relative)), relative);
}

// 【補足】拡張機能のマニフェストを読み、Qwen 形式の設定オブジェクトに揃えて返す。
// 優先順位:
// 1. qwen-extension.json（Qwen ネイティブ形式）
// 2. gemini-extension.json（Gemini CLI 形式。gemini-converter.ts で変換）
// 3. .claude-plugin/plugin.json または .qoder-plugin/plugin.json（Claude Code / Qoder プラグイン形式。
//    claude-converter.ts で変換し、commands 等の資源パス指定は元の値を引き継ぐ）
// 4. plugin.json（agent-plugins.org のスキーマ 1.0.0 を宣言しているものだけ）
// 2〜4 の形式では、ここで LSP サーバー・チャネル・ワークフロー・executor・outputStyles を非対応として拒否する
// （qwen-extension.json の場合は compileManagedExtensionPackage() 側の rejectFields() で同様に拒否される）。
async function rawConfig(
  root: string,
  files: readonly string[],
): Promise<Record<string, unknown>> {
  if (files.includes('qwen-extension.json'))
    return readObject(root, 'qwen-extension.json');
  if (files.includes('gemini-extension.json')) {
    const raw = await readObject(root, 'gemini-extension.json');
    rejectFields(
      raw,
      ['lspServers', 'channels', 'workflows', 'executor', 'outputStyles'],
      'gemini-extension.json',
    );
    return { ...raw, ...convertGeminiToQwenConfig(root) };
  }
  const pluginFile = files.includes('.claude-plugin/plugin.json')
    ? '.claude-plugin/plugin.json'
    : files.includes('.qoder-plugin/plugin.json')
      ? '.qoder-plugin/plugin.json'
      : undefined;
  if (pluginFile) {
    const raw = await readObject(root, pluginFile);
    rejectFields(
      raw,
      ['lspServers', 'channels', 'workflows', 'outputStyles', 'executor'],
      pluginFile,
    );
    const config: Record<string, unknown> = {
      ...convertClaudeToQwenConfig(raw as unknown as ClaudePluginConfig),
      name: raw['name'],
      version: raw['version'] ?? '1.0.0',
    };
    for (const key of [
      'commands',
      'skills',
      'agents',
      'contextFileName',
      'settings',
      'mcpServers',
      'hooks',
    ])
      if (raw[key] !== undefined) config[key] = raw[key];
    return config;
  }
  if (files.includes('plugin.json')) {
    const raw = await readObject(root, 'plugin.json');
    if (
      raw['$schema'] !==
      'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json'
    )
      throw new ManagedPackageCompatibilityError([
        'plugin.json: unsupported schema',
      ]);
    rejectFields(
      raw,
      ['lspServers', 'channels', 'workflows', 'executor', 'outputStyles'],
      'plugin.json',
    );
    return { ...raw, name: raw['name'], version: raw['version'] ?? '1.0.0' };
  }
  throw new ManagedPackageCompatibilityError(['extension manifest missing']);
}

// 【補足】設定の key（'skills' 等）から資源ディレクトリのリストを得る。
// 未指定なら fallback（例: 'skills'）、文字列なら 1 要素の配列にする。各要素は相対パスとして検証する。
function resourceRoots(
  config: Record<string, unknown>,
  key: string,
  fallback: string,
): string[] {
  const value = config[key] ?? fallback;
  const roots = typeof value === 'string' ? [value] : value;
  if (!Array.isArray(roots) || roots.some((item) => typeof item !== 'string'))
    throw new ManagedPackageCompatibilityError([
      `${key}: invalid resource roots`,
    ]);
  return (roots as string[]).map(managedPackageRelativePath);
}

// 【補足】files のうち、roots のいずれかと一致するかその配下にあるものだけを返す。
function selectedFiles(
  files: readonly string[],
  roots: readonly string[],
): string[] {
  return files.filter((file) =>
    roots.some((root) => file === root || file.startsWith(`${root}/`)),
  );
}

// 【補足】エージェント定義の tools 等のリストを正規化する。"a, b" のようなカンマ区切り文字列も配列も受け付け、
// 各要素を resolveBuiltinToolName() で組み込みツールの正式名に変換する（別名を吸収。該当しなければそのまま）。
function strings(value: unknown, field: string): string[] | undefined {
  if (value === undefined) return undefined;
  const entries =
    typeof value === 'string'
      ? value
          .split(',')
          .map((item) => item.trim())
          .filter(Boolean)
      : value;
  if (
    !Array.isArray(entries) ||
    entries.some((entry) => typeof entry !== 'string' || !entry)
  )
    throw new ManagedPackageCompatibilityError([`${field}: invalid list`]);
  return (entries as string[]).map(
    (entry) => resolveBuiltinToolName(entry) ?? entry,
  );
}

// 【補足】展開済みの拡張機能ディレクトリ root を検証し、マニフェストと contributions を生成する。
// options:
// - target: 実行環境のプラットフォーム。パッケージに managedTarget があれば一致を検証する。
// - workspaceDirectory / environment: `${...}` プレースホルダーの置換に使う値。
// - resolveRecipes: false なら MCP / フックのプレースホルダーを置換しない（公開用マニフェストの比較等）。
// 処理の流れ:
// 1. ファイル列挙、秘密ファイルの混入チェック、マニフェスト読み込み（rawConfig）。
// 2. ターゲット検証、非対応の項目・ディレクトリ（workflows/ channels/ lsp/）の拒否、名前の検証。
// 3. skills → commands → agents → context → MCP → hooks → settings の順に contributions を組み立てる。
// 4. resolveRecipes なら `${変数}` を environment で置換（未定義の変数はエラー）。
// 5. 名前の重複・個数上限を検証し、含まれるコンポーネント種別の一覧をマニフェストに記録する。
export async function compileManagedExtensionPackage(
  root: string,
  options: {
    target: ManagedPackageTarget;
    workspaceDirectory?: string;
    environment?: Readonly<Record<string, string>>;
    resolveRecipes?: boolean;
  },
): Promise<CompiledManagedPackage> {
  const files = await listManagedPackageFiles(root);
  if (
    files.some((file) =>
      file
        .split('/')
        .some((part) => PRIVATE_FILES.has(part) || part.startsWith('.env.')),
    )
  )
    throw new ManagedPackageCompatibilityError([
      'package contains private settings or credentials',
    ]);
  const config = await rawConfig(root, files);
  // 【補足】managedTarget は prepareManagedExtensionPackage() がパッケージ化時に書き込む値。
  // 作成時と異なる OS、または特定 arch 向けなのに異なる arch の実行環境なら拒否する。
  let packageTarget = options.target;
  if (config['managedTarget'] !== undefined) {
    const target = object(config['managedTarget'], 'managedTarget');
    if (
      target['platform'] !== options.target.platform ||
      (target['arch'] !== 'any' && target['arch'] !== options.target.arch)
    ) {
      throw new ManagedPackageCompatibilityError([
        'package target does not match this Runtime',
      ]);
    }
    packageTarget = {
      platform: options.target.platform,
      arch: target['arch'] as ManagedPackageTarget['arch'],
    };
  }
  rejectFields(
    config,
    ['lspServers', 'channels', 'workflows', 'executor', 'outputStyles'],
    'manifest',
  );
  if (files.some((file) => /^(?:workflows|channels|lsp)\//.test(file)))
    throw new ManagedPackageCompatibilityError([
      'package contains unsupported executable components',
    ]);
  // 【補足】拡張機能名は英数字で始まり、英数字・`_`・`.`・`-` のみ許可。
  // 名前は Skill やコマンドの接頭辞（`<name>:<id>`）にも使われるため厳しく制限する。
  const name = text(config['name'], 'name', 128);
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(name))
    throw new ManagedPackageCompatibilityError(['name: invalid identity']);
  const contributions: ManagedPackageContributions = {
    skills: [],
    commands: [],
    agents: [],
    context: [],
    mcpServers: {},
    hooks: {},
    settings: [],
  };
  // 【補足】Skill: 資源ディレクトリ配下の `*/SKILL.md` を読み込み、名前を `<拡張名>:<Skill 名>` 形式に修飾する。
  // フロントマターの disableModelInvocation / userInvocable を呼び出し可否フラグに変換する。
  for (const file of selectedFiles(
    files,
    resourceRoots(config, 'skills', 'skills'),
  ).filter((file) => file.endsWith('/SKILL.md'))) {
    const content = await readText(root, file);
    let skill: ReturnType<typeof parseManagedSkillContent>;
    try {
      skill = parseManagedSkillContent(content, file);
    } catch (error) {
      if (error instanceof ManagedSkillCompatibilityError)
        throw new ManagedPackageCompatibilityError([
          `${file}: ${error.message}`,
        ]);
      throw error;
    }
    contributions.skills.push({
      name: qualifySkillName(name, skill.name),
      description: skill.description,
      body: skill.body,
      assetDirectory: path.posix.dirname(file),
      model_invocable: skill.disableModelInvocation !== true,
      user_invocable: skill.userInvocable !== false,
    });
  }
  // 【補足】コマンド: .md（フロントマター + 本文）または .toml（prompt キーを持つ定義）を読む。
  // ツール許可・フック・モデル指定・context・agent といった項目は非対応として拒否する。
  // コマンド名はディレクトリ階層を `:` でつなぐ（例: commands/git/commit.md → `<拡張名>:git:commit`）。
  // 元のファイル名中の `:` は区切りと衝突するので `_` に置換する。
  const commandRoots = resourceRoots(config, 'commands', 'commands');
  for (const file of selectedFiles(files, commandRoots).filter((file) =>
    /\.(?:md|toml)$/.test(file),
  )) {
    const content = await readText(root, file);
    const parsed = file.endsWith('.toml')
      ? { metadata: {}, body: '', definition: object(parseToml(content), file) }
      : { ...frontmatter(content), definition: undefined };
    if (!parsed.definition)
      MarkdownCommandDefSchema.parse({
        frontmatter: parsed.metadata,
        prompt: parsed.body,
      });
    const metadata = parsed.definition ?? parsed.metadata;
    rejectFields(
      metadata,
      ['allowed-tools', 'allowedTools', 'hooks', 'model', 'context', 'agent'],
      file,
    );
    const relative = commandRoots.find((entry) => file.startsWith(`${entry}/`));
    const authored = (
      relative ? file.slice(relative.length + 1) : path.posix.basename(file)
    )
      .replace(/\.(?:md|toml)$/, '')
      .split('/')
      .map((part) => part.replaceAll(':', '_'))
      .join(':');
    contributions.commands.push({
      name: `${name}:${authored}`,
      description:
        typeof metadata['description'] === 'string'
          ? metadata['description']
          : authored,
      prompt: text(parsed.definition?.['prompt'] ?? parsed.body, file),
      ...(typeof metadata['argument-hint'] === 'string'
        ? { argumentHint: metadata['argument-hint'] }
        : {}),
      modelInvocable:
        metadata['disable-model-invocation'] !== true &&
        metadata['disable-model-invocation'] !== 'true',
    });
  }
  // 【補足】サブエージェント: agents/ 配下の .md を読み、本文をシステムプロンプトとする。
  // MCP・フック・実行環境・権限モード・バックグラウンド実行・メモリなど、
  // 実行時の振る舞いや権限を変える項目は Managed 環境では非対応として拒否する。
  // `...(cond ? { key: v } : {})` は条件付きでプロパティを追加するスプレッド構文の定番パターン。
  for (const file of selectedFiles(
    files,
    resourceRoots(config, 'agents', 'agents'),
  ).filter((file) => file.endsWith('.md'))) {
    const { metadata, body } = frontmatter(await readText(root, file));
    rejectFields(
      metadata,
      [
        'mcpServers',
        'mcp_servers',
        'hooks',
        'executor',
        'container',
        'isolation',
        'skills',
        'permissionMode',
        'approvalMode',
        'background',
        'memory',
      ],
      file,
    );
    const agent: ManagedPackageAgent = {
      name: `${name}:${text(metadata['name'] ?? path.posix.basename(file, '.md'), file, 128)}`,
      description: text(metadata['description'], `${file}.description`, 4096),
      systemPrompt: text(body, file),
      ...(metadata['tools'] !== undefined
        ? { tools: strings(metadata['tools'], file) }
        : {}),
      ...(metadata['disallowedTools'] !== undefined
        ? { disallowedTools: strings(metadata['disallowedTools'], file) }
        : {}),
      ...(metadata['model'] !== undefined
        ? { model: text(metadata['model'], `${file}.model`, 512) }
        : {}),
    };
    contributions.agents.push(agent);
  }
  // 【補足】コンテキストファイル: contextFileName 未指定なら QWEN.md、無ければ system-prompt.md を探す。
  const contextRoots =
    config['contextFileName'] === undefined
      ? files.includes('QWEN.md')
        ? ['QWEN.md']
        : files.includes('system-prompt.md')
          ? ['system-prompt.md']
          : []
      : resourceRoots(config, 'contextFileName', 'QWEN.md');
  for (const file of contextRoots)
    contributions.context.push({
      path: file,
      body: await readText(root, file),
    });
  // 【補足】MCP サーバー定義: マニフェストの mcpServers（オブジェクトまたは JSON ファイルへのパス）、
  // 無ければ .mcp.json、さらに無ければ mcp.json を探す。各定義は managed-mcp-recipe.ts で検証する
  // （この段階では `${...}` プレースホルダーを許可）。
  let mcp = config['mcpServers'];
  if (typeof mcp === 'string')
    mcp = await readObject(root, managedPackageRelativePath(mcp));
  if (mcp === undefined && files.includes('.mcp.json')) {
    const loaded = await readObject(root, '.mcp.json');
    mcp = loaded['mcpServers'] ?? loaded;
  }
  if (mcp === undefined && files.includes('mcp.json')) {
    const loaded = await readObject(root, 'mcp.json');
    mcp = loaded['mcpServers'] ?? loaded['servers'] ?? loaded;
  }
  if (mcp !== undefined)
    contributions.mcpServers = Object.fromEntries(
      Object.entries(object(mcp, 'mcpServers')).map(([name, recipe]) => [
        name,
        parseManagedMcpRecipe(recipe, { allowPlaceholders: true }),
      ]),
    );
  // 【補足】フック定義: マニフェストの hooks（オブジェクトまたはファイルパス）、無ければ hooks/hooks.json。
  // `{ hooks: {...} }` で包まれていても中身だけを取り出す。
  let hooks = config['hooks'];
  if (typeof hooks === 'string')
    hooks = await readObject(root, managedPackageRelativePath(hooks));
  if (hooks === undefined && files.includes('hooks/hooks.json'))
    hooks = await readObject(root, 'hooks/hooks.json');
  if (hooks !== undefined) {
    const loaded = object(hooks, 'hooks');
    contributions.hooks = object(loaded['hooks'] ?? loaded, 'hooks');
  }
  // 【補足】設定（settings）: ユーザーが値を与える環境変数の定義。環境変数名は識別子形式に限定し、
  // QWEN_MANAGED_ 接頭辞や拡張ルート等の予約名を使わせない（内部変数の上書きを防ぐ）。
  if (config['settings'] !== undefined) {
    if (!Array.isArray(config['settings']))
      throw new ManagedPackageCompatibilityError(['settings: invalid list']);
    contributions.settings = config['settings'].map((entry: unknown) => {
      const setting = object(entry, 'setting');
      const envVar = text(setting['envVar'], 'setting.envVar', 128);
      if (
        !/^[A-Za-z_][A-Za-z0-9_]*$/.test(envVar) ||
        envVar.startsWith('QWEN_MANAGED_') ||
        [
          'QWEN_EXTENSION_ROOT',
          'CLAUDE_PLUGIN_ROOT',
          'extensionPath',
          'workspacePath',
        ].includes(envVar)
      )
        throw new ManagedPackageCompatibilityError([
          'setting.envVar: reserved or invalid',
        ]);
      return {
        name: text(setting['name'], 'setting.name', 512),
        envVar,
        sensitive: setting['sensitive'] === true,
      };
    });
  }
  // 【補足】プレースホルダー置換: MCP 定義とフック定義の中の `${変数名}` を environment の値に置き換える。
  // 拡張ルート（extensionPath / CLAUDE_PLUGIN_ROOT / QWEN_EXTENSION_ROOT）とワークスペースパスは
  // ここで自動的に与えられる。未定義の変数があれば「設定が必要」としてエラーにする。
  // hydrate は文字列・配列・オブジェクトを再帰的にたどる関数。置換後に MCP 定義を再検証する。
  if (options.resolveRecipes !== false) {
    const environment: Readonly<Record<string, string>> = {
      ...options.environment,
      extensionPath: root,
      CLAUDE_PLUGIN_ROOT: root,
      QWEN_EXTENSION_ROOT: root,
      workspacePath: options.workspaceDirectory ?? '',
      workspaceFolder: options.workspaceDirectory ?? '',
      pathSeparator: '/',
      '/': '/',
    };
    const hydrate = (value: unknown): unknown => {
      if (typeof value === 'string')
        return value.replace(/\$\{([^}]+)\}/g, (_, variable: string) => {
          if (!Object.hasOwn(environment, variable))
            throw new ManagedPackageCompatibilityError([
              `setting ${variable}: required`,
            ]);
          return environment[variable];
        });
      if (Array.isArray(value)) return value.map(hydrate);
      if (value && typeof value === 'object')
        return Object.fromEntries(
          Object.entries(value).map(([key, item]) => [key, hydrate(item)]),
        );
      return value;
    };
    contributions.mcpServers = Object.fromEntries(
      Object.entries(
        hydrate(contributions.mcpServers) as Record<string, unknown>,
      ).map(([name, recipe]) => [name, parseManagedMcpRecipe(recipe)]),
    );
    contributions.hooks = hydrate(contributions.hooks) as Record<
      string,
      unknown
    >;
  }
  // 【補足】Skill・コマンド・エージェントそれぞれで名前の重複を禁止（Set の要素数と配列長を比較）。
  // さらに Skill 256 件・MCP サーバー 16 件・設定 128 件の上限を超えたら拒否する。
  for (const entries of [
    contributions.skills,
    contributions.commands,
    contributions.agents,
  ]) {
    if (new Set(entries.map((entry) => entry.name)).size !== entries.length)
      throw new ManagedPackageCompatibilityError([
        'duplicate component identity',
      ]);
  }
  if (
    contributions.skills.length > 256 ||
    Object.keys(contributions.mcpServers).length > 16 ||
    contributions.settings.length > 128
  )
    throw new ManagedPackageCompatibilityError([
      'component catalog limit exceeded',
    ]);
  // 【補足】実際に中身があるコンポーネントの種別だけをマニフェストに列挙する。
  // managedSource（取得元の種類とリビジョン）があればマニフェストに含める。
  const components: ManagedPackageComponent[] = [];
  if (contributions.skills.length) components.push('skills');
  if (contributions.commands.length) components.push('commands');
  if (contributions.agents.length) components.push('agents');
  if (contributions.context.length) components.push('context');
  if (Object.keys(contributions.mcpServers).length) components.push('mcp');
  if (Object.keys(contributions.hooks).length) components.push('hooks');
  if (contributions.settings.length) components.push('settings');
  return {
    manifest: {
      schemaVersion: 1,
      compilerVersion: MANAGED_PACKAGE_COMPILER_VERSION,
      name,
      version: text(config['version'] ?? '1.0.0', 'version', 128),
      target: packageTarget,
      components,
      ...(config['managedSource']
        ? {
            sourceType: text(
              object(config['managedSource'], 'managedSource')['type'],
              'sourceType',
              64,
            ),
            sourceRevision: text(
              object(config['managedSource'], 'managedSource')['revision'],
              'sourceRevision',
              256,
            ),
          }
        : {}),
    },
    contributions,
  };
}

// 【補足】インストール元情報（source）から拡張機能を取得し、Managed パッケージのアーカイブを作る。
// 戻り値: archivePath（destination/package.tar.gz）、packageDigest（SHA-256 の 16 進文字列）、
// manifest（コンパイル結果）、sourceRevision（git のコミット・npm のバージョン・リリースタグ等）。
// 処理の流れ:
// 1. ローカル系ソースで、すでにインストール済みのディレクトリ（.qwen-extension-install.json あり）は拒否
//    （インストール時の加工が入っているため、元のソースを要求する）。
// 2. 一時ディレクトリに source.type に応じて取得（git clone / npm / GitHub Release / アーカイブ URL /
//    ローカルアーカイブ展開 / ローカルディレクトリのコピー）。ダウンロード系は資源上限を強制する。
// 3. 秘密ファイル（PRIVATE_FILES, .env.*）を再帰的に削除（scrub）。
// 4. マニフェストを qwen-extension.json として書き直し、managedTarget と managedSource を埋め込む。
// 5. compileManagedExtensionPackage() で互換性を検証（プレースホルダーは未解決のまま）。
// 6. ファイル権限を 755/644 に正規化し、mtime を含めず（noMtime）ソート順で tar.gz を作る
//    → 同じ内容なら同じダイジェストになる再現可能なアーカイブにするため。
// 7. サイズ上限を確認し、SHA-256 を計算して返す。一時ディレクトリは finally で必ず削除する。
// AbortSignal（signal）で途中キャンセル可能。
export async function prepareManagedExtensionPackage(
  source: ExtensionInstallMetadata,
  options: {
    target: ManagedPackageTarget;
    destination: string;
    signal?: AbortSignal;
  },
): Promise<{
  archivePath: string;
  packageDigest: string;
  manifest: ManagedPackageManifest;
  sourceRevision: string;
}> {
  if (['local', 'link', 'snapshot'].includes(source.type)) {
    const isDirectory = (await fs.stat(source.source)).isDirectory();
    const installed =
      isDirectory &&
      (await fs
        .lstat(path.join(source.source, '.qwen-extension-install.json'))
        .catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') throw error;
          return undefined;
        }));
    if (installed)
      throw new ManagedPackageCompatibilityError([
        'installed package requires its original source',
      ]);
  }
  const temporary = await fs.mkdtemp(
    path.join(os.tmpdir(), 'qwen-managed-package-'),
  );
  const root = path.join(temporary, 'package');
  await fs.mkdir(root);
  let sourceRevision = source.ref ?? '';
  try {
    if (source.type === 'git')
      sourceRevision = await cloneFromGit(source, root, options.signal);
    else if (source.type === 'npm') {
      const result = await downloadFromNpmRegistry(
        { ...source },
        root,
        options.signal,
        { enforceResourceLimits: true },
      );
      sourceRevision = result.version;
    } else if (source.type === 'github-release') {
      const result = await downloadFromGitHubRelease(
        source,
        root,
        options.signal,
        options.target,
        { enforceResourceLimits: true },
      );
      sourceRevision = result.tagName;
    } else if (source.type === 'archive-url')
      await downloadFromArchiveUrl(source, root, options.signal, {
        enforceResourceLimits: true,
      });
    else if (/\.(?:zip|tar\.gz)$/i.test(source.source))
      await extractArchiveFile(source.source, root, options.signal, {
        enforceResourceLimits: true,
      });
    else {
      const files = await listManagedPackageFiles(source.source, true);
      for (const file of files) {
        const destination = path.join(root, file);
        await fs.mkdir(path.dirname(destination), { recursive: true });
        await fs.copyFile(path.join(source.source, file), destination);
      }
    }
    options.signal?.throwIfAborted();
    const scrub = async (directory: string): Promise<void> => {
      for (const entry of await fs.readdir(directory, {
        withFileTypes: true,
      })) {
        const file = path.join(directory, entry.name);
        if (PRIVATE_FILES.has(entry.name) || entry.name.startsWith('.env.')) {
          await fs.rm(file, { recursive: true, force: true });
        } else if (entry.isDirectory()) await scrub(file);
      }
    };
    await scrub(root);
    let files = await listManagedPackageFiles(root);
    const config = await rawConfig(root, files);
    config['managedTarget'] = options.target;
    config['managedSource'] = {
      type:
        source.type === 'local'
          ? /\.(?:zip|tar\.gz)$/i.test(source.source)
            ? 'archive'
            : 'directory'
          : source.type,
      revision:
        sourceRevision || text(config['version'] ?? 'snapshot', 'version', 128),
    };
    await fs.writeFile(
      path.join(root, 'qwen-extension.json'),
      JSON.stringify(config),
    );
    files = await listManagedPackageFiles(root);
    const compiled = await compileManagedExtensionPackage(root, {
      target: options.target,
      resolveRecipes: false,
    });
    await fs.mkdir(options.destination, { recursive: true });
    const archivePath = path.join(options.destination, 'package.tar.gz');
    for (const file of files) {
      const absolute = path.join(root, file);
      const mode = (await fs.stat(absolute)).mode;
      await fs.chmod(absolute, mode & 0o111 ? 0o755 : 0o644);
    }
    await tar.create(
      {
        cwd: root,
        file: archivePath,
        gzip: true,
        portable: true,
        noMtime: true,
      },
      files.sort(),
    );
    if ((await fs.stat(archivePath)).size > MANAGED_PACKAGE_MAX_ARCHIVE_BYTES)
      throw new ManagedPackageCompatibilityError([
        'compressed package limit exceeded',
      ]);
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(archivePath)) hash.update(chunk);
    const packageDigest = hash.digest('hex');
    return {
      archivePath,
      packageDigest,
      manifest: compiled.manifest,
      sourceRevision: sourceRevision || packageDigest,
    };
  } finally {
    await fs.rm(temporary, { recursive: true, force: true });
  }
}
