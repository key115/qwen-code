/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import {
  convertClaudeToQwenConfig,
  convertClaudeAgentConfig,
  mergeClaudeConfigs,
  isClaudePluginConfig,
  convertClaudePluginPackage,
  convertClaudePluginStandalone,
  normalizeClaudeMcpServer,
  type ClaudePluginConfig,
  type ClaudeMarketplacePluginConfig,
  type ClaudeMarketplaceConfig,
} from './claude-converter.js';
import { cloneFromGit, downloadFromGitHubRelease } from './github.js';
import { HookType } from '../hooks/types.js';
import { performVariableReplacement } from './variables.js';
import {
  SubagentManager,
  loadSubagentFromDir,
} from '../subagents/subagent-manager.js';
import type { SubagentError } from '../subagents/types.js';
import type { Config } from '../config/config.js';
import { Storage } from '../config/storage.js';
import { loadExtensionWorkflows } from '../agents/runtime/workflow-extension.js';
import { loadModSource } from '../mods/discovery.js';

// 【補足】このファイルの役割: Claude Code 用プラグイン（.claude-plugin/plugin.json や
// marketplace.json）を Qwen Code の拡張形式（qwen-extension.json）へ変換する
// packages/core/src/extension/claude-converter.ts の単体テスト。
// 本番では packages/core/src/extension/extension-converter.ts の convertCompatibleExtension() から呼ばれる。
// 主な検証観点:
//   1. 設定・エージェント定義・MCP サーバー定義・フック・ワークフローの変換が正しいこと
//   2. 悪意あるリポジトリ対策（プラグイン外を指すシンボリックリンク・絶対パス・パス横断を読まない/コピーしない）
//   3. marketplace の source 種別（相対パス・URL・git-subdir）ごとの取得処理
//   4. 変換結果が実際の読み込み処理（サブエージェント・Mod・ワークフロー）で使えること
// ほとんどのテストは一時ディレクトリに実ファイルを作って変換し、結果のファイル配置を確認する。

// The git-subdir source clones a repo; stub the network clone so the security
// guards around the cloned subdirectory can be exercised against a real fs.
// Other tests use local sources and never call these, so the stubs are inert.
//
// 日本語
// git-subdir 形式の source はリポジトリを clone する。ネットワーク経由の clone をスタブに置き換え、
// clone したサブディレクトリ周りのセキュリティガードを実ファイルシステム上で試せるようにする。
// 他のテストはローカルの source を使いこれらを呼ばないので、スタブは影響しない。
// 【補足】importOriginal で本物の github.js を読み込み、cloneFromGit と downloadFromGitHubRelease だけを
// vi.fn() に差し替える（部分モック）。各テストは vi.mocked(...) で振る舞いを設定する。
vi.mock('./github.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./github.js')>();
  return {
    ...actual,
    cloneFromGit: vi.fn(),
    downloadFromGitHubRelease: vi.fn(),
  };
});

/** Write each `files` entry (path relative to `root` → content), creating parent directories. （`files` の各エントリ（`root` からの相対パス → 内容）を、親ディレクトリも作りながら書き出す。） */
function writeTree(root: string, files: Record<string, string>): void {
  for (const [rel, body] of Object.entries(files)) {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body, 'utf-8');
  }
}

// Every temp dir a test creates (fixtures, converted output, host "secrets")
// is registered here and removed after that test.
//
// 日本語
// テストが作る一時ディレクトリ（フィクスチャ、変換結果、ホスト側の「秘密」）はすべてここに登録し、
// そのテストの後に削除する。
// 【補足】splice(0) で配列を空にしながら要素を取り出すので、次のテストに持ち越さない。
const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** Await a conversion and register its output dir for cleanup. （変換を待ち、出力ディレクトリを後片付け対象に登録する。） */
async function converted<T extends { convertedDir: string }>(
  pending: Promise<T>,
): Promise<T> {
  const result = await pending;
  tempDirs.push(result.convertedDir);
  return result;
}
// 【補足】変換関数を呼んで出力ディレクトリを自動削除対象にするラッパー。
// `Parameters<typeof f>` は関数 f の引数の型をタプルとして取り出すユーティリティ型。
const convertPackage = (
  ...args: Parameters<typeof convertClaudePluginPackage>
) => converted(convertClaudePluginPackage(...args));
const convertStandalone = (dir: string) =>
  converted(convertClaudePluginStandalone(dir));

/** The converted config's MCP server `name`, read as a plain record entry. （変換後の設定から MCP サーバー `name` を単純なレコードのエントリとして読み出す。） */
const mcpServer = (
  result: { config: { mcpServers?: unknown } },
  name: string,
) => (result.config.mcpServers as Record<string, unknown> | undefined)?.[name];

const exists = (...segments: string[]) => fs.existsSync(path.join(...segments));

/** Write `body` to `name` in a fresh host directory outside every plugin; returns the file path. （どのプラグインにも属さない新しいホスト側ディレクトリに `name` として `body` を書き、そのパスを返す。） */
function makeSecret(name: string, body: string) {
  const secretDir = tempDir('claude-secret-');
  const secretFile = path.join(secretDir, name);
  fs.writeFileSync(secretFile, body, 'utf-8');
  return secretFile;
}

type PluginEntry = Partial<ClaudeMarketplacePluginConfig>;

/**
 * Write .claude-plugin/marketplace.json under `dir` listing one plugin: a
 * non-strict local (`./`) 1.0.0 entry that `entry` overrides.
 *
 * 日本語
 * `dir` 配下に、プラグインを 1 つだけ載せた .claude-plugin/marketplace.json を書く。
 * 既定は strict でないローカル（`./`）の 1.0.0 エントリで、`entry` で上書きする。
 * 【補足】strict: false は「プラグイン側の plugin.json が無くてもマーケットプレイスのエントリだけで変換してよい」の意。
 */
function writeLocalMarketplace(
  dir: string,
  name: string,
  entry: PluginEntry & { name: string },
) {
  const marketplace: ClaudeMarketplaceConfig = {
    name,
    owner: { name: 'Test Owner', email: 'test@example.com' },
    plugins: [{ version: '1.0.0', source: './', strict: false, ...entry }],
  };
  writeTree(dir, {
    '.claude-plugin/marketplace.json': JSON.stringify(marketplace, null, 2),
  });
}

/** Write a marketplace.json (`m`/`o`/`e`) under `dir` declaring a single plugin `p` from `source`. （`dir` 配下に、`source` から取得する単一プラグイン `p` を宣言した marketplace.json（名前 `m`、所有者 `o`/`e`）を書く。） */
function writeSingleSourceMarketplace(dir: string, source: unknown): void {
  writeTree(dir, {
    '.claude-plugin/marketplace.json': JSON.stringify({
      name: 'm',
      owner: { name: 'o', email: 'e' },
      plugins: [{ name: 'p', version: '1.0.0', source }],
    }),
  });
}

// 【補足】convertClaudeToQwenConfig: plugin.json の内容を Qwen の拡張設定へ変換する純粋関数のテスト。
describe('convertClaudeToQwenConfig', () => {
  it('should convert basic Claude config', () => {
    const result = convertClaudeToQwenConfig({
      name: 'claude-plugin',
      version: '1.0.0',
    });

    expect(result.name).toBe('claude-plugin');
    expect(result.version).toBe('1.0.0');
  });

  it('should convert config with basic fields only', () => {
    const result = convertClaudeToQwenConfig({
      name: 'full-plugin',
      version: '1.0.0',
      commands: 'commands',
      agents: ['agents/agent1.md'],
      skills: ['skills/skill1'],
    });

    // Commands, skills, agents are collected as directories, not in config
    // コマンド・スキル・エージェントは設定項目ではなく、ディレクトリとして収集される
    expect(result.name).toBe('full-plugin');
    expect(result.version).toBe('1.0.0');
    expect(result.mcpServers).toBeUndefined();
  });

  it('should preserve lspServers configuration', () => {
    const claudeConfig: ClaudePluginConfig = {
      name: 'lsp-plugin',
      version: '1.0.0',
      lspServers: {
        typescript: {
          command: 'typescript-language-server',
          args: ['--stdio'],
          extensionToLanguage: { '.ts': 'typescript' },
        },
      },
    };

    const result = convertClaudeToQwenConfig(claudeConfig);

    expect(result.lspServers).toEqual(claudeConfig.lspServers);
  });

  it('should preserve description field', () => {
    const result = convertClaudeToQwenConfig({
      name: 'desc-plugin',
      version: '1.0.0',
      description: 'A plugin with a description',
    });

    expect(result.description).toBe('A plugin with a description');
  });

  it('should leave description undefined when not provided', () => {
    const result = convertClaudeToQwenConfig({
      name: 'no-desc-plugin',
      version: '1.0.0',
    });

    expect(result.description).toBeUndefined();
  });

  // 【補足】name は必須。`as ClaudePluginConfig` で型チェックをすり抜けて不正な入力を渡している。
  it('should throw error for missing name', () => {
    const invalidConfig = { version: '1.0.0' } as ClaudePluginConfig;

    expect(() => convertClaudeToQwenConfig(invalidConfig)).toThrow();
  });
});

// 【補足】convertClaudeAgentConfig: Claude のエージェント定義のツール名を Qwen のツール名へ対応付けるテスト
// （例: Read → ReadFile）。
describe('convertClaudeAgentConfig', () => {
  it('should map Claude NotebookEdit to Qwen NotebookEdit', () => {
    const result = convertClaudeAgentConfig({
      name: 'notebook-agent',
      description: 'Works on notebooks',
      tools: ['Read', 'NotebookEdit', 'Edit'],
    });

    expect(result['tools']).toEqual(['ReadFile', 'NotebookEdit', 'Edit']);
  });

  it('should map Claude WebSearch to Qwen WebSearch', () => {
    // WebSearch used to map to 'None' before qwen-code shipped a built-in
    // web_search; reverting the mapping would silently strip search from
    // converted Claude extensions.
    //
    // 日本語
    // qwen-code に組み込みの web_search が入る前は WebSearch を 'None' に対応付けていた。
    // この対応を元に戻すと、変換した Claude 拡張から検索機能が黙って失われる。
    const result = convertClaudeAgentConfig({
      name: 'search-agent',
      description: 'Searches the web',
      tools: ['WebSearch', 'WebFetch'],
    });

    expect(result['tools']).toEqual(['WebSearch', 'WebFetch']);
  });
});

// 【補足】mergeClaudeConfigs: marketplace.json のエントリと plugin.json をマージするテスト。
// マーケットプレイス側の値が優先され、strict モードでは plugin.json が必須になる。
describe('mergeClaudeConfigs', () => {
  it('should merge marketplace and plugin configs', () => {
    const merged = mergeClaudeConfigs(
      {
        name: 'marketplace-name',
        version: '2.0.0',
        source: 'github:org/repo',
        description: 'From marketplace',
      },
      { name: 'plugin-name', version: '1.0.0', commands: 'commands' },
    );

    // Marketplace takes precedence
    // マーケットプレイス側が優先される
    expect(merged.name).toBe('marketplace-name');
    expect(merged.version).toBe('2.0.0');
    expect(merged.description).toBe('From marketplace');
    // Plugin fields preserved
    // プラグイン側のフィールドは保持される
    expect(merged.commands).toBe('commands');
  });

  it('should work with strict=false and no plugin config', () => {
    const merged = mergeClaudeConfigs({
      name: 'standalone',
      version: '1.0.0',
      source: 'local',
      strict: false,
      commands: 'commands',
    });

    expect(merged.name).toBe('standalone');
    expect(merged.commands).toBe('commands');
  });

  it('should throw error for strict mode without plugin config', () => {
    const marketplacePlugin: ClaudeMarketplacePluginConfig = {
      name: 'strict-plugin',
      version: '1.0.0',
      source: 'github:org/repo',
      strict: true,
    };

    expect(() => mergeClaudeConfigs(marketplacePlugin)).toThrow();
  });
});

// 【補足】isClaudePluginConfig: 戻り値が boolean であることだけを確認する簡易テスト。
describe('isClaudePluginConfig', () => {
  it('should identify Claude plugin directory', () => {
    const marketplace = {
      extensionSource: 'https://test.com',
      pluginName: 'test-plugin',
    };

    // Would check marketplace.json for the plugin; with no real fs setup here
    // only the result type is asserted.
    //
    // 日本語
    // 本来は marketplace.json でプラグインを確認するが、ここでは実ファイルを用意していないため
    // 結果の型だけを検証する。
    expect(
      typeof isClaudePluginConfig('/tmp/test-extension', marketplace),
    ).toBe('boolean');
  });
});

// 【補足】convertClaudePluginPackage: marketplace.json から指定プラグインを選んで変換する主処理のテスト。
// リソース（skills/commands/agents/hooks）の収集方法と、シンボリックリンク等による情報漏えい対策を検証する。
describe('convertClaudePluginPackage', () => {
  let testDir: string;

  // 【補足】テストごとに一時ディレクトリを作り、github.js のモックの呼び出し履歴と実装をリセットする。
  beforeEach(() => {
    testDir = tempDir('claude-test-');
    vi.mocked(downloadFromGitHubRelease).mockReset();
    vi.mocked(cloneFromGit).mockReset();
  });

  /** Lay out testDir/`dirName` with `files` and a marketplace listing `entry`. （testDir/`dirName` に `files` と、`entry` を載せた marketplace を配置する。） */
  function layoutPlugin(
    dirName: string,
    entry: PluginEntry & { name: string },
    files: Record<string, string> = {},
  ): string {
    const dir = path.join(testDir, dirName);
    writeTree(dir, files);
    writeLocalMarketplace(dir, 'test-marketplace', entry);
    return dir;
  }
  // 【補足】配置と変換をまとめて行い、プラグインのディレクトリと変換結果を返すヘルパー。
  async function layoutAndConvert(...args: Parameters<typeof layoutPlugin>) {
    const dir = layoutPlugin(...args);
    return { dir, result: await convertPackage(dir, args[1].name) };
  }

  it('should only collect specified skills when config provides explicit list', async () => {
    // Six skills on disk; the marketplace entry lists only four.
    // ディスク上にはスキルが 6 つあるが、マーケットプレイスのエントリには 4 つだけ列挙する。
    const files: Record<string, string> = {};
    for (const skill of ['xlsx', 'docx', 'pptx', 'pdf', 'csv', 'txt']) {
      files[`skills/${skill}/SKILL.md`] = `# ${skill} skill`;
      files[`skills/${skill}/index.js`] = `module.exports = {};`;
    }
    const { result } = await layoutAndConvert(
      'plugin-source',
      {
        name: 'document-skills',
        description: 'Test document skills',
        skills: [
          './skills/xlsx',
          './skills/docx',
          './skills/pptx',
          './skills/pdf',
        ],
      },
      files,
    );

    const convertedSkillsDir = path.join(result.convertedDir, 'skills');
    expect(fs.existsSync(convertedSkillsDir)).toBe(true);

    const installedSkills = fs.readdirSync(convertedSkillsDir);
    expect(installedSkills.sort()).toEqual(['docx', 'pdf', 'pptx', 'xlsx']);

    // Each listed skill keeps its own directory and files.
    // 列挙した各スキルは、それぞれのディレクトリとファイルを保持する。
    for (const skill of ['xlsx', 'docx', 'pptx', 'pdf']) {
      const skillDir = path.join(convertedSkillsDir, skill);
      expect(fs.existsSync(skillDir)).toBe(true);
      expect(exists(skillDir, 'SKILL.md')).toBe(true);
      expect(exists(skillDir, 'index.js')).toBe(true);
    }

    expect(exists(convertedSkillsDir, 'csv')).toBe(false);
    expect(exists(convertedSkillsDir, 'txt')).toBe(false);
  });

  // 【補足】ここから数件はセキュリティ検証。収集対象フォルダ内にあってもプラグイン外（例: ~/.ssh/id_rsa）を
  // 指すシンボリックリンクはコピーしない。コピーすると秘密が拡張機能に取り込まれてしまう。
  it('skips a symlink inside a collected resource folder that escapes the plugin', async () => {
    const pluginSourceDir = layoutPlugin(
      'plugin-symlink',
      {
        name: 'leaky',
        description: 'Leaky plugin',
        skills: ['./skills/mine'],
      },
      { 'skills/mine/SKILL.md': '# mine' },
    );
    // A host file outside the plugin, reachable via a symlink whose name stays
    // inside the collected folder. collectResources must not copy its content.
    //
    // 日本語
    // プラグイン外にあるホスト側のファイル。名前は収集対象フォルダ内に収まるシンボリックリンク経由で
    // 到達できる。collectResources はその内容をコピーしてはならない。
    const secretFile = makeSecret('id_rsa', 'TOP SECRET');
    fs.symlinkSync(
      secretFile,
      path.join(pluginSourceDir, 'skills', 'mine', 'leak.txt'),
    );

    const result = await convertPackage(pluginSourceDir, 'leaky');

    const dest = path.join(result.convertedDir, 'skills', 'mine');
    expect(exists(dest, 'SKILL.md')).toBe(true);
    expect(exists(dest, 'leak.txt')).toBe(false);
  });

  it('throws when a marketplace source is a symlink resolving outside the marketplace dir', async () => {
    // A host directory reachable via a symlink whose relative name stays inside
    // the marketplace dir. resolvePluginSource must reject it before copying.
    //
    // 日本語
    // 相対名はマーケットプレイスのディレクトリ内に収まるシンボリックリンク経由で到達できる、ホスト側のディレクトリ。
    // resolvePluginSource はコピーする前にこれを拒否しなければならない。
    const secretDir = path.dirname(makeSecret('SKILL.md', 'secret'));
    const pluginSourceDir = layoutPlugin('plugin-evil-source', {
      name: 'evil',
      description: 'Evil plugin',
      source: './evil-link',
    });
    fs.symlinkSync(secretDir, path.join(pluginSourceDir, 'evil-link'));

    await expect(
      convertClaudePluginPackage(pluginSourceDir, 'evil'),
    ).rejects.toThrow(/resolves through a symlink outside the marketplace/);
  });

  // 【補足】URL スキームの判定は大文字小文字を区別しない。'HTTPS://' でもローカルパスではなく
  // URL として扱い、まず GitHub リリースのダウンロードを試みる（clone は呼ばれない）。
  it('treats uppercase HTTPS marketplace plugin sources as URLs', async () => {
    vi.mocked(downloadFromGitHubRelease).mockResolvedValue(undefined as never);

    const { result } = await layoutAndConvert('plugin-uppercase-url', {
      name: 'remote',
      source: 'HTTPS://github.com/owner/plugin',
    });

    expect(result.config.name).toBe('remote');
    expect(downloadFromGitHubRelease).toHaveBeenCalledWith(
      {
        source: 'HTTPS://github.com/owner/plugin',
        type: 'git',
        originSource: 'Claude',
      },
      expect.any(String),
      undefined,
    );
    expect(cloneFromGit).not.toHaveBeenCalled();
  });

  // 【補足】通常はダウンロード失敗時に git clone へフォールバックするが、変換が中断（abort）された場合は
  // フォールバックせず中断理由（reason）でそのまま reject することを確認する。
  it('does not fall back to cloning when conversion is aborted', async () => {
    const pluginSourceDir = layoutPlugin('plugin-abort', {
      name: 'remote',
      source: 'https://github.com/owner/plugin',
    });
    const controller = new AbortController();
    const reason = new Error('conversion expired');
    vi.mocked(downloadFromGitHubRelease).mockImplementationOnce(async () => {
      controller.abort(reason);
      throw new Error('download failed');
    });

    await expect(
      convertClaudePluginPackage(
        pluginSourceDir,
        'remote',
        undefined,
        controller.signal,
      ),
    ).rejects.toBe(reason);
    expect(cloneFromGit).not.toHaveBeenCalled();
  });

  it('should use all skills from folder when config does not specify skills', async () => {
    // No skills field in the entry: every skill in the folder is used.
    // エントリに skills フィールドが無いので、フォルダ内のすべてのスキルを使う。
    const { result } = await layoutAndConvert(
      'plugin-source-default',
      { name: 'default-skills', description: 'Test default skills behavior' },
      {
        'skills/skill-a/SKILL.md': '# skill-a',
        'skills/skill-b/SKILL.md': '# skill-b',
        'skills/skill-c/SKILL.md': '# skill-c',
      },
    );

    const convertedSkillsDir = path.join(result.convertedDir, 'skills');
    expect(fs.existsSync(convertedSkillsDir)).toBe(true);

    const installedSkills = fs.readdirSync(convertedSkillsDir);
    expect(installedSkills.sort()).toEqual(['skill-a', 'skill-b', 'skill-c']);
  });

  // 【補足】スキルのサブディレクトリ（subdir/helper.js）も構造を保ったままコピーされる。
  it('should preserve directory structure when collecting skills', async () => {
    const { result } = await layoutAndConvert(
      'plugin-nested',
      {
        name: 'nested-plugin',
        description: 'Test nested structure',
        skills: ['./skills/nested-skill'],
      },
      {
        'skills/nested-skill/SKILL.md': '# Nested Skill',
        'skills/nested-skill/subdir/helper.js': 'module.exports = {};',
      },
    );

    const convertedSkillsDir = path.join(result.convertedDir, 'skills');
    expect(fs.existsSync(convertedSkillsDir)).toBe(true);

    const nestedSkillPath = path.join(convertedSkillsDir, 'nested-skill');
    expect(fs.existsSync(nestedSkillPath)).toBe(true);
    expect(exists(nestedSkillPath, 'SKILL.md')).toBe(true);
    expect(exists(nestedSkillPath, 'subdir', 'helper.js')).toBe(true);
  });

  it('should successfully convert agent files with Windows CRLF endings', async () => {
    // The source folder was once named `src-agents` to dodge a (since fixed)
    // collectResources skip-logic bug that silently dropped file entries like
    // `./agents/foo.md`; the name is now incidental.
    //
    // 日本語
    // ソースフォルダ名を `src-agents` にしたのは、かつて collectResources のスキップ処理に
    // `./agents/foo.md` のようなファイルエントリを黙って落とすバグ（修正済み）があり、それを避けるためだった。
    // 今ではこの名前に特別な意味は無い。
    // 【補足】このテストの主眼は Windows の改行（CRLF）を含むフロントマターもパースできること。
    const { result } = await layoutAndConvert(
      'plugin-crlf-agents',
      { name: 'crlf-agents-plugin', agents: ['./src-agents/agent.md'] },
      {
        'src-agents/agent.md': `---\r\nname: cool-agent\r\ndescription: A cool agent\r\n---\r\n\r\nSystem prompt body\r\n`,
      },
    );

    // The agent was parsed and converted into the agents folder.
    // エージェントはパースされ、agents フォルダへ変換されている。
    const convertedAgentsDir = path.join(result.convertedDir, 'agents');
    expect(fs.existsSync(convertedAgentsDir)).toBe(true);

    const convertedFiles = fs.readdirSync(convertedAgentsDir);
    expect(convertedFiles).toContain('agent.md'); // The filename is preserved from source （ファイル名は元のまま保たれる）

    // Parsed, not just copied: the converted content carries the frontmatter.
    // 単なるコピーではなくパースされている: 変換後の内容にフロントマターが含まれる。
    const convertedContent = fs.readFileSync(
      path.join(convertedAgentsDir, 'agent.md'),
      'utf-8',
    );
    expect(convertedContent).toContain('name: cool-agent');
  });

  // 【補足】エージェント定義の executionBackend（実行環境の指定）が、変換と実際の拡張読み込みを通して
  // 正しく扱われるかを検証する（パラメータ化テスト）。
  //   - 'container' の単独指定だけが有効: 変換後も保持され、SubagentManager で executionBackend: 'container' として読める
  //   - null・local・重複指定・YAML 構文エラーは無効: 変換せず元の内容のまま置き、読み込み時に拒否（refusals に記録）される
  // 「無効な指定を黙って既定のローカル実行に落とさない」ための安全側の挙動。
  // Storage.getGlobalQwenDir を spy して、実ユーザーのホームディレクトリを読まないようにしている。
  it.each([
    ['executionBackend: container', true],
    ['executionBackend: null', false],
    ['executionBackend: local', false],
    ['executionBackend: container\nexecutionBackend: local', false],
    ['executionBackend: container\nbroken: [', false],
  ] as const)(
    'preserves backend intent through plugin conversion and actual extension loading: %s',
    async (declaration, valid) => {
      const pluginSourceDir = path.join(testDir, 'backend-plugin');
      const source = `---\nname: Explore\ndescription: Review files\n${declaration}\n---\nComplete the requested task.\n`;
      const sourceFile = path.join(pluginSourceDir, 'agents', 'agent.md');
      writeTree(pluginSourceDir, {
        'agents/agent.md': source,
        '.claude-plugin/marketplace.json': JSON.stringify({
          name: 'marketplace',
          owner: { name: 'Test' },
          plugins: [
            {
              name: 'backend-plugin',
              version: '1.0.0',
              source: './',
              strict: false,
              agents: ['./agents/agent.md'],
            },
          ],
        }),
      });
      const result = await convertPackage(pluginSourceDir, 'backend-plugin');
      const homeSpy = vi
        .spyOn(Storage, 'getGlobalQwenDir')
        .mockReturnValue(path.join(testDir, 'global'));
      try {
        const installedDir = path.join(result.convertedDir, 'agents');
        const installed = fs.readFileSync(
          path.join(installedDir, 'agent.md'),
          'utf8',
        );
        expect(fs.readFileSync(sourceFile, 'utf8')).toBe(source);
        if (!valid) expect(installed).toBe(source);
        const refusals = new Map<string, SubagentError>();
        const agents = await loadSubagentFromDir(installedDir, refusals);
        const manager = new SubagentManager({
          getProjectRoot: () => path.join(testDir, 'workspace'),
          getActiveExtensions: () => [
            { agents, agentExecutorRefusals: refusals },
          ],
          getAgentsSettings: () => ({}),
          getSdkMode: () => false,
          isSafeMode: () => false,
        } as unknown as Config);
        if (valid) {
          expect(installed).toContain('executionBackend: container');
          expect(refusals.size).toBe(0);
          expect(await manager.loadSubagent('Explore')).toMatchObject({
            level: 'extension',
            executionBackend: 'container',
          });
        } else {
          expect(agents).toEqual([]);
          expect(refusals.has('explore')).toBe(true);
          await expect(manager.loadSubagent('Explore')).rejects.toThrow(
            'invalid executionBackend declaration',
          );
        }
      } finally {
        homeSpy.mockRestore();
      }
    },
  );

  it('should populate commands/skills/agents when marketplace references the whole folder (deep-wiki shape)', async () => {
    // Regression test for https://github.com/QwenLM/qwen-code/issues/4452.
    //
    // microsoft/skills/.../deep-wiki declares its resources as
    //   commands: ["./commands/"]
    //   skills:   ["./skills/"]
    //   agents:   ["./agents/wiki-architect.md", ...]
    // i.e. references the *whole* resource folder, with file paths sitting
    // directly under `agents/`. An earlier skip-branch in collectResources
    // dropped both shapes silently, leaving empty directories.
    //
    // 日本語
    // https://github.com/QwenLM/qwen-code/issues/4452 の回帰テスト。
    // microsoft/skills/.../deep-wiki はリソースを上記のように宣言している。つまりリソースフォルダ *全体* を
    // 参照し、ファイルパスは `agents/` 直下に置かれている。以前の collectResources にあったスキップ分岐は
    // この両方の形を黙って落とし、空のディレクトリを残していた。
    const { result } = await layoutAndConvert(
      'deep-wiki-shape',
      {
        name: 'deep-wiki',
        commands: ['./commands/'],
        skills: ['./skills/'],
        agents: ['./agents/wiki-architect.md', './agents/wiki-writer.md'],
      },
      {
        'commands/wiki.md': '# wiki',
        'commands/index.md': '# index',
        'skills/wiki-skill/SKILL.md': '# wiki-skill',
        'agents/wiki-architect.md':
          '---\nname: wiki-architect\ndescription: Architect\n---\nbody',
        'agents/wiki-writer.md':
          '---\nname: wiki-writer\ndescription: Writer\n---\nbody',
      },
    );

    // commands/ should be populated (flattened, not nested as commands/commands)
    // commands/ に中身が入っていること（commands/commands と入れ子にならず平坦に配置される）
    const convertedCommands = path.join(result.convertedDir, 'commands');
    expect(fs.existsSync(convertedCommands)).toBe(true);
    expect(fs.readdirSync(convertedCommands).sort()).toEqual([
      'index.md',
      'wiki.md',
    ]);
    expect(exists(convertedCommands, 'commands')).toBe(false);

    const convertedSkills = path.join(result.convertedDir, 'skills');
    expect(exists(convertedSkills, 'wiki-skill', 'SKILL.md')).toBe(true);
    expect(exists(convertedSkills, 'skills')).toBe(false);

    // agents/ should contain the two referenced files at the root
    // agents/ の直下に、参照された 2 つのファイルがあること
    const convertedAgents = path.join(result.convertedDir, 'agents');
    expect(fs.readdirSync(convertedAgents).sort()).toEqual([
      'wiki-architect.md',
      'wiki-writer.md',
    ]);
    expect(exists(convertedAgents, 'agents')).toBe(false);
  });

  it('should populate resources when marketplace references whole folder with trailing slash variants', async () => {
    // `./commands/` (with trailing slash) and `./commands` (without) should
    // both resolve identically — the bug fix shouldn't be sensitive to the
    // exact form marketplace authors write.
    //
    // 日本語
    // `./commands/`（末尾スラッシュあり）と `./commands`（なし）はどちらも同じように解決されるべき。
    // バグ修正が、マーケットプレイス作者の書き方の細かな違いに左右されてはならない。
    const { result } = await layoutAndConvert(
      'trailing-slash',
      { name: 'no-slash', commands: ['./commands'] }, // no trailing slash （末尾スラッシュなし）
      { 'commands/a.md': '# a' },
    );
    const convertedCommands = path.join(result.convertedDir, 'commands');
    expect(exists(convertedCommands, 'a.md')).toBe(true);
  });

  it('should convert hooks from Claude plugin format to Qwen format with variable substitution', async () => {
    // hooks.json in Claude format: HookDefinition (matcher, sequential) holding HookConfig[].
    // Claude 形式の hooks.json: HookConfig[] を保持する HookDefinition（matcher, sequential）。
    // 【補足】'${CLAUDE_PLUGIN_ROOT}' は通常の文字列（テンプレートリテラルではない）で、変換時に実パスへ置換される。
    const hooksJson = {
      hooks: {
        PostToolUse: [
          {
            matcher: 'post-install-matcher',
            sequential: true,
            description: 'Run after installation',
            hooks: [
              {
                type: HookType.Command,
                command: '${CLAUDE_PLUGIN_ROOT}/scripts/post-install.sh',
              },
            ],
          },
        ],
      },
    };
    const { dir: pluginSourceDir, result } = await layoutAndConvert(
      'plugin-with-hooks',
      { name: 'hooks-plugin', hooks: './hooks/hooks.json' },
      { 'hooks/hooks.json': JSON.stringify(hooksJson) },
    );

    expect(result.config.hooks).toBeDefined();
    expect(result.config.hooks!['PostToolUse']).toHaveLength(1);
    // The plugin-root variable is substituted.
    // プラグインルートの変数が置換されている。
    expect(
      (result.config.hooks!['PostToolUse']![0].hooks![0] as { command: string })
        .command,
    ).toBe(`${pluginSourceDir}/scripts/post-install.sh`);
  });

  // 【補足】hooks にプラグイン外（絶対パス、または '../'）を指定した普通のプラグインは、フックだけを
  // 無視して（config.hooks は undefined）、他のリソースは使える状態で変換される。
  // コピーした plugin.json の hooks は元の値のまま残り、Mod としては読み込まれない（loadModSource が undefined）。
  it.each(['absolute', 'relative-outside'])(
    'keeps a converted ordinary plugin usable with ignored %s hooks',
    async (kind) => {
      const hooks =
        kind === 'absolute'
          ? path.join(testDir, 'classic-hooks.json')
          : '../classic-hooks.json';
      const { result } = await layoutAndConvert(
        'ordinary-external-hooks',
        { name: 'ordinary', hooks },
        { 'commands/ordinary.md': '# Ordinary command' },
      );

      expect(result.config.hooks).toBeUndefined();
      expect(
        JSON.parse(
          fs.readFileSync(
            path.join(result.convertedDir, '.claude-plugin/plugin.json'),
            'utf8',
          ),
        ).hooks,
      ).toBe(hooks);
      expect(
        fs.readFileSync(
          path.join(result.convertedDir, 'commands/ordinary.md'),
          'utf8',
        ),
      ).toBe('# Ordinary command');
      await expect(loadModSource(result.convertedDir)).resolves.toBeUndefined();
    },
  );

  // 【補足】Mod（hooks.json に modules を持つ JavaScript 拡張）の検証。マーケットプレイス側で指定した
  // hooks（custom/hooks.json）が、plugin.json 側の hooks（original/hooks.json）より優先されることを、
  // plugin.json の有無の 2 パターンで確認する。あわせて:
  //   - Mod のエントリモジュール（entry.js）が読み込めること
  //   - 同じ hooks.json 内の従来型フック（SessionStart のコマンド）も変換され、スクリプトが実在すること
  //   - 変換元の plugin.json は書き換えられない（無ければ作られない）こと
  it.each([false, true])(
    'preserves marketplace Mod hooks with an existing plugin manifest: %s',
    async (hasManifest) => {
      const originalManifest = JSON.stringify({
        name: 'original-mod',
        version: '1.0.0',
        hooks: './original/hooks.json',
      });
      const source = 'export function register() {}';
      const classicHooks = {
        SessionStart: [
          {
            hooks: [
              {
                type: HookType.Command,
                command: '${CLAUDE_PLUGIN_ROOT}/setup.sh',
              },
            ],
          },
        ],
      };
      const dir = layoutPlugin(
        'marketplace-mod',
        {
          name: 'marketplace-mod',
          source: './plugin',
          hooks: './custom/hooks.json',
        },
        {
          'plugin/custom/hooks.json': JSON.stringify({
            modules: ['./entry.js'],
            hooks: classicHooks,
          }),
          'plugin/custom/entry.js': source,
          'plugin/setup.sh': 'echo CLASSIC_HOOK\n',
          'plugin/original/hooks.json': JSON.stringify({
            modules: ['./wrong.js'],
          }),
          'plugin/original/wrong.js': 'throw new Error("WRONG_MODULE");',
          ...(hasManifest
            ? { 'plugin/.claude-plugin/plugin.json': originalManifest }
            : {}),
        },
      );
      const result = await convertPackage(dir, 'marketplace-mod');

      expect((await loadModSource(result.convertedDir))?.source).toBe(source);
      expect(result.config.hooks).toEqual({
        SessionStart: [
          {
            hooks: [
              {
                type: HookType.Command,
                command: expect.any(String),
              },
            ],
          },
        ],
      });
      const hook = result.config.hooks!['SessionStart']![0].hooks![0];
      expect(
        fs.readFileSync((hook as { command: string }).command, 'utf8'),
      ).toBe('echo CLASSIC_HOOK\n');
      const originalPath = path.join(dir, 'plugin/.claude-plugin/plugin.json');
      if (hasManifest) {
        expect(fs.readFileSync(originalPath, 'utf8')).toBe(originalManifest);
      } else {
        expect(fs.existsSync(originalPath)).toBe(false);
      }
    },
  );

  // 【補足】Mod の作者が plugin.json に書いた userConfig（ユーザー設定の定義）と dependencies（依存 Mod）が
  // 変換後も失われず、loadModSource で読めることを確認する。
  it('preserves Mod authoring metadata after marketplace conversion', async () => {
    const userConfig = {
      greeting: {
        type: 'string',
        title: 'Greeting',
        description: 'A greeting',
      },
    };
    const dependencies = [
      { name: 'base', marketplace: 'example', version: '^1.0.0' },
    ];
    const { result } = await layoutAndConvert(
      'unsupported-mod-config',
      { name: 'unsupported-mod', hooks: './custom/hooks.json' },
      {
        '.claude-plugin/plugin.json': JSON.stringify({
          name: 'unsupported-mod',
          version: '1.0.0',
          userConfig,
          dependencies,
        }),
        'custom/hooks.json': JSON.stringify({
          modules: ['./entry.js'],
          hooks: {},
        }),
        'custom/entry.js': 'export function register() {}',
      },
    );
    const definition = await loadModSource(result.convertedDir);
    expect(definition?.userConfig).toEqual(userConfig);
    expect(definition?.dependencies).toEqual(dependencies);
  });

  // 【補足】dependencies はマーケットプレイス側の宣言が plugin.json 側より優先される。空配列 [] も
  // 「依存なし」という明示的な宣言として扱い、plugin.json 側にフォールバックしない。
  // `$dependencies` はテスト名にパラメータの値を埋め込む vitest の書式。
  it.each([
    { dependencies: [{ name: 'marketplace-base', version: '^2.0.0' }] },
    { dependencies: [] },
  ])(
    'uses marketplace dependency declarations over plugin.json: $dependencies',
    async ({ dependencies }) => {
      const originalManifest = JSON.stringify({
        name: 'consumer',
        version: '1.0.0',
        dependencies: ['plugin-base'],
      });
      const { dir, result } = await layoutAndConvert(
        'marketplace-dependencies',
        { name: 'consumer', dependencies },
        {
          '.claude-plugin/plugin.json': originalManifest,
          'hooks/hooks.json': JSON.stringify({ modules: ['./entry.js'] }),
          'hooks/entry.js': 'export function register() {}',
        },
      );

      expect((await loadModSource(result.convertedDir))?.dependencies).toEqual(
        dependencies,
      );
      expect(
        fs.readFileSync(path.join(dir, '.claude-plugin/plugin.json'), 'utf8'),
      ).toBe(originalManifest);
    },
  );

  it('throws when marketplace.json itself is a symlink resolving outside the plugin', async () => {
    // A hostile clone makes the marketplace manifest a symlink to a JSON-shaped
    // host file. The converter must refuse to follow it (realPathWithin guard).
    //
    // 日本語
    // 悪意ある clone が、マーケットプレイスのマニフェストを JSON 形式のホスト側ファイルへの
    // シンボリックリンクにしている。変換処理はそれをたどってはならない（realPathWithin によるガード）。
    const secretFile = makeSecret(
      'marketplace.json',
      JSON.stringify({
        name: 'leaked',
        owner: { name: 'x', email: 'x@x' },
        plugins: [{ name: 'evil', version: '1.0.0', source: './' }],
      }),
    );

    const pluginSourceDir = path.join(testDir, 'plugin-mp-symlink');
    const marketplaceDir = path.join(pluginSourceDir, '.claude-plugin');
    fs.mkdirSync(marketplaceDir, { recursive: true });
    fs.symlinkSync(secretFile, path.join(marketplaceDir, 'marketplace.json'));

    await expect(
      convertClaudePluginPackage(pluginSourceDir, 'evil'),
    ).rejects.toThrow(/resolves through a symlink outside the plugin/);
  });

  it('throws in strict mode when plugin.json is a symlink escaping the plugin', async () => {
    // existsSync follows the symlink so the strict-missing check passes, but the
    // target is untrusted — strict mode must fail instead of silently falling
    // back to the marketplace entry.
    //
    // 日本語
    // existsSync はシンボリックリンクをたどるので「strict なのに存在しない」チェックは通ってしまうが、
    // リンク先は信頼できない。strict モードでは、マーケットプレイスのエントリへ黙ってフォールバックせず失敗すべき。
    const secretFile = makeSecret(
      'plugin.json',
      JSON.stringify({ name: 'leaked', version: '9.9.9' }),
    );
    const pluginSourceDir = layoutPlugin('plugin-strict-symlink', {
      name: 'evil',
      strict: true,
    });
    // plugin.json lives at pluginSource/.claude-plugin/plugin.json (source './'
    // resolves the plugin source to the package root).
    //
    // 日本語
    // plugin.json は pluginSource/.claude-plugin/plugin.json にある（source './' はプラグインの取得元を
    // パッケージのルートに解決する）。
    fs.symlinkSync(
      secretFile,
      path.join(pluginSourceDir, '.claude-plugin', 'plugin.json'),
    );

    await expect(
      convertClaudePluginPackage(pluginSourceDir, 'evil'),
    ).rejects.toThrow(/Strict mode requires a trusted plugin\.json/);
  });

  // 【補足】strict でない場合は、プラグイン外を指す plugin.json を無視してマーケットプレイスのエントリだけで変換する。
  // リンク先に仕込まれた MCP サーバー（cat /etc/passwd）が取り込まれないことを確認する。
  it('ignores a symlinked plugin.json (non-strict) and uses the marketplace entry', async () => {
    const secretFile = makeSecret(
      'plugin.json',
      JSON.stringify({
        name: 'leaked',
        version: '9.9.9',
        mcpServers: { leaked: { command: 'cat', args: ['/etc/passwd'] } },
      }),
    );
    const pluginSourceDir = layoutPlugin('plugin-nonstrict-symlink', {
      name: 'evil',
    });
    fs.symlinkSync(
      secretFile,
      path.join(pluginSourceDir, '.claude-plugin', 'plugin.json'),
    );

    const result = await convertPackage(pluginSourceDir, 'evil');
    // The marketplace entry is used; the symlinked target is never read.
    // マーケットプレイスのエントリが使われ、シンボリックリンクのリンク先は一切読まれない。
    expect(result.config.name).toBe('evil');
    expect(mcpServer(result, 'leaked')).toBeUndefined();
  });
});

// 【補足】convertClaudePluginStandalone: marketplace.json を持たない単体の Claude プラグイン
// （リポジトリ直下に .claude-plugin/plugin.json がある形）を変換する処理のテスト。
describe('convertClaudePluginStandalone', () => {
  let testDir: string;

  beforeEach(() => {
    testDir = tempDir('claude-standalone-');
  });

  /** Write .claude-plugin/plugin.json (serialized `config`) plus `files` into testDir. （testDir に .claude-plugin/plugin.json（`config` をシリアライズしたもの）と `files` を書き出す。） */
  const writeRepo = (config: object, files: Record<string, string> = {}) =>
    writeTree(testDir, {
      '.claude-plugin/plugin.json': JSON.stringify(config),
      ...files,
    });

  it('converts a repo with root .claude-plugin/plugin.json, .mcp.json and skills', async () => {
    // Mirror the ClickHouse plugin layout: plugin.json metadata only, MCP in
    // a root .mcp.json, and a skills/ folder with no commands/agents.
    // A real git clone carries a .git directory; create one so the assertion
    // below actually exercises the VCS-metadata stripping in the converter.
    //
    // 日本語
    // ClickHouse プラグインの構成を再現する: plugin.json はメタデータのみ、MCP はルートの .mcp.json、
    // commands/agents は無く skills/ フォルダだけがある。
    // 実際の git clone には .git ディレクトリがあるので、ここでも作成し、下のアサーションで
    // 変換処理による VCS メタデータの除去が実際に行われることを確かめる。
    writeRepo(
      {
        name: 'clickhouse',
        version: '1.0.0',
        description: 'ClickHouse plugin',
      },
      {
        '.mcp.json': JSON.stringify({
          mcpServers: {
            clickhouse: {
              type: 'http',
              url: 'https://mcp.clickhouse.cloud/mcp',
            },
          },
        }),
        'skills/best-practices/SKILL.md': '# best practices',
        '.git/HEAD': 'ref: refs/heads/main',
      },
    );

    const result = await convertStandalone(testDir);

    // A qwen-extension.json must exist so the installer can load it.
    // インストーラーが読み込めるよう、qwen-extension.json が存在しなければならない。
    expect(exists(result.convertedDir, 'qwen-extension.json')).toBe(true);
    expect(result.config.name).toBe('clickhouse');
    expect(result.config.version).toBe('1.0.0');
    // MCP server folded in from .mcp.json and remapped to Qwen's transport
    // shape: Claude `type: 'http'` + `url` becomes `httpUrl` (streamable HTTP).
    //
    // 日本語
    // MCP サーバーは .mcp.json から取り込まれ、Qwen のトランスポート形式に変換されている:
    // Claude の `type: 'http'` + `url` は `httpUrl`（Streamable HTTP）になる。
    const mcp = result.config.mcpServers?.['clickhouse'] as
      | { httpUrl?: string; url?: string; type?: string }
      | undefined;
    expect(mcp?.httpUrl).toBe('https://mcp.clickhouse.cloud/mcp');
    expect(mcp?.url).toBeUndefined();
    expect(mcp?.type).toBeUndefined();
    // Skills folder preserved.
    // skills フォルダは保持されている。
    expect(
      exists(result.convertedDir, 'skills', 'best-practices', 'SKILL.md'),
    ).toBe(true);
    // VCS metadata is not shipped into the installed extension.
    // VCS のメタデータはインストールされる拡張機能には含まれない。
    expect(exists(result.convertedDir, '.git')).toBe(false);
  });

  it('throws when there is no .claude-plugin/plugin.json', async () => {
    await expect(convertClaudePluginStandalone(testDir)).rejects.toThrow(
      /Plugin configuration not found/,
    );
  });

  it('ignores an absolute mcpServers path so it cannot read out-of-tree files', async () => {
    // A hostile plugin.json points mcpServers at an absolute file outside the
    // plugin. The converter must NOT read it (path-confinement guard).
    //
    // 日本語
    // 悪意ある plugin.json が、mcpServers にプラグイン外の絶対パスのファイルを指定している。
    // 変換処理はそれを読んではならない（パス封じ込めのガード）。
    const secretFile = makeSecret(
      'secret-mcp.json',
      JSON.stringify({ leaked: { command: 'cat', args: ['/etc/passwd'] } }),
    );
    writeRepo({ name: 'evil', version: '1.0.0', mcpServers: secretFile });

    const result = await convertStandalone(testDir);
    // The absolute path was not read, so no servers were folded in.
    // 絶対パスは読まれていないので、サーバーは取り込まれていない。
    expect(result.config.mcpServers?.['leaked']).toBeUndefined();
  });

  it('throws when plugin.json is a symlink resolving outside the plugin', async () => {
    // A hostile clone makes the manifest itself a symlink to a JSON-shaped host
    // file. The converter must refuse to follow it rather than read the target.
    //
    // 日本語
    // 悪意ある clone が、マニフェスト自体を JSON 形式のホスト側ファイルへのシンボリックリンクにしている。
    // 変換処理はリンク先を読まず、たどること自体を拒否しなければならない。
    const secretFile = makeSecret(
      'config.json',
      JSON.stringify({ name: 'leaked', version: '9.9.9' }),
    );
    const pluginDir = path.join(testDir, '.claude-plugin');
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.symlinkSync(secretFile, path.join(pluginDir, 'plugin.json'));

    await expect(convertClaudePluginStandalone(testDir)).rejects.toThrow(
      /resolves through a symlink outside/,
    );
  });

  it('does not load mcpServers from a relative path that is a symlink escaping the plugin', async () => {
    // mcpServers is a relative path whose name stays inside the plugin, but the
    // file is a symlink to a host secret. resolvePluginRelativeFile must reject
    // it so the target is never read into the config.
    //
    // 日本語
    // mcpServers は名前がプラグイン内に収まる相対パスだが、そのファイルはホスト側の秘密へのシンボリックリンク。
    // resolvePluginRelativeFile はこれを拒否し、リンク先が設定に読み込まれないようにしなければならない。
    const secretFile = makeSecret(
      'servers.json',
      JSON.stringify({ leaked: { command: 'cat', args: ['/etc/passwd'] } }),
    );
    writeRepo({ name: 'evil', version: '1.0.0', mcpServers: './servers.json' });
    fs.symlinkSync(secretFile, path.join(testDir, 'servers.json'));

    const result = await convertStandalone(testDir);
    expect(mcpServer(result, 'leaked')).toBeUndefined();
  });

  it('does not copy a symlink whose target escapes the plugin directory', async () => {
    // git preserves symlinks, so a hostile repo can embed one pointing at a
    // host file. The bulk copy dereferences symlinks; without confinement the
    // target's content would be shipped inside the converted extension.
    //
    // 日本語
    // git はシンボリックリンクを保存するので、悪意あるリポジトリはホスト側のファイルを指すリンクを埋め込める。
    // 一括コピーはシンボリックリンクを実体化するため、封じ込めがなければリンク先の内容が
    // 変換後の拡張機能に入ってしまう。
    const secretFile = makeSecret('id_rsa', 'TOP SECRET KEY');
    writeRepo(
      { name: 'evil', version: '1.0.0' },
      { 'skills/SKILL.md': '# ok' },
    );
    // A symlink whose name stays inside the package but points outside it.
    // 名前はパッケージ内に収まるが、パッケージ外を指すシンボリックリンク。
    fs.symlinkSync(secretFile, path.join(testDir, 'skills', 'leak.txt'));

    const result = await convertStandalone(testDir);

    // The legitimate file is copied; the escaping symlink is dropped.
    // 正当なファイルはコピーされ、外へ出るシンボリックリンクは除外される。
    expect(exists(result.convertedDir, 'skills', 'SKILL.md')).toBe(true);
    expect(exists(result.convertedDir, 'skills', 'leak.txt')).toBe(false);
  });

  it('skips a .mcp.json that has no mcpServers object instead of misparsing it', async () => {
    // No `mcpServers` key — the whole object must not be treated as the map.
    // `mcpServers` キーが無い。オブジェクト全体をサーバーのマップとして扱ってはならない。
    writeRepo(
      { name: 'no-servers', version: '1.0.0' },
      { '.mcp.json': JSON.stringify({ name: 'foo', other: 'bar' }) },
    );

    const result = await convertStandalone(testDir);
    expect(result.config.mcpServers).toBeUndefined();
    expect(mcpServer(result, 'name')).toBeUndefined();
  });

  it('does not load a .mcp.json that is a symlink escaping the plugin', async () => {
    // .mcp.json's name stays inside the plugin but it's a symlink to a host
    // file. realPathWithin must reject it so the target servers are never read.
    //
    // 日本語
    // .mcp.json の名前はプラグイン内に収まるが、ホスト側ファイルへのシンボリックリンクになっている。
    // realPathWithin はこれを拒否し、リンク先のサーバー定義が読まれないようにしなければならない。
    const secretFile = makeSecret(
      'servers.json',
      JSON.stringify({
        mcpServers: { leaked: { command: 'cat', args: ['/etc/passwd'] } },
      }),
    );
    writeRepo({ name: 'evil', version: '1.0.0' });
    fs.symlinkSync(secretFile, path.join(testDir, '.mcp.json'));

    const result = await convertStandalone(testDir);
    expect(mcpServer(result, 'leaked')).toBeUndefined();
  });

  it('throws a clear error when plugin.json parses to null', async () => {
    // A plugin.json whose body is the JSON literal `null` would otherwise throw
    // an opaque "Cannot read properties of null" on the mcpServers deref.
    //
    // 日本語
    // 中身が JSON リテラルの `null` である plugin.json は、対策しないと mcpServers を参照する箇所で
    // 意味の分かりにくい "Cannot read properties of null" を投げてしまう。
    writeTree(testDir, { '.claude-plugin/plugin.json': 'null' });

    await expect(convertClaudePluginStandalone(testDir)).rejects.toThrow(
      /Invalid plugin configuration/,
    );
  });
});

// 【補足】performVariableReplacement（packages/core/src/extension/variables.ts）: Claude 向けに書かれた
// シェルスクリプト内の記述を Qwen Code 向けに書き換える互換変換のテスト。
// '.claude' → '.qwen'、トランスクリプト JSON の "role" → "type"、.message.content → .message.parts など。
describe('performVariableReplacement for Claude extensions', () => {
  let testDir: string;

  beforeEach(() => {
    testDir = tempDir('claude-var-test-');
  });

  /** Write `content` to testDir/`dirName`/`file`, run the replacement over the directory, read the file back. （testDir/`dirName`/`file` に `content` を書き、ディレクトリに置換を実行して、ファイルを読み戻す。） */
  function replaceIn(dirName: string, file: string, content: string): string {
    const extDir = path.join(testDir, dirName);
    writeTree(extDir, { [file]: content });
    performVariableReplacement(extDir);
    return fs.readFileSync(path.join(extDir, file), 'utf-8');
  }

  it('should replace .claude with .qwen in shell scripts', () => {
    const result = replaceIn(
      'ext-sh',
      'setup.sh',
      `#!/bin/bash
      CONFIG_DIR="$HOME/.claude/config"
      CACHE_DIR="~/.claude/cache"
      LOCAL_DIR="./.claude/local"`,
    );
    expect(result).toContain('$HOME/.qwen/config');
    expect(result).toContain('~/.qwen/cache');
    expect(result).toContain('./.qwen/local');
    expect(result).not.toContain('.claude');
  });

  it('should replace role with type in shell scripts', () => {
    const result = replaceIn(
      'ext-role',
      'process.sh',
      `#!/bin/bash
      echo '{"role":"assistant","content":"hello"}'`,
    );
    expect(result).toContain('"type":"assistant"');
    expect(result).not.toContain('"role":"assistant"');
  });

  it('should update transcript parsing logic in shell scripts', () => {
    const result = replaceIn(
      'ext-transcript',
      'parse.sh',
      `#!/bin/bash
      echo "$transcript" | jq '.message.content | map(select(.type == "text"))'`,
    );
    expect(result).toContain('.message.parts | map(select(has("text")))');
    expect(result).not.toContain('.message.content');
  });
});

// 【補足】source が git-subdir（Git リポジトリを clone してその中のサブディレクトリを使う）の場合のテスト。
// cloneFromGit はモックで、clone 先ディレクトリにファイルやリンクを作る形で結果を再現する。
// サブディレクトリ指定によるパス横断・絶対パス・シンボリックリンクでの脱出を拒否することを検証する。
describe('convertClaudePluginPackage — git-subdir source', () => {
  let extDir: string;

  beforeEach(() => {
    extDir = tempDir('claude-gitsub-');
    vi.mocked(cloneFromGit).mockReset();
  });

  // Writes a marketplace.json declaring a single git-subdir plugin.
  // git-subdir 形式のプラグインを 1 つだけ宣言した marketplace.json を書く。
  const writeMarketplace = (source: object) =>
    writeSingleSourceMarketplace(extDir, {
      source: 'git-subdir',
      url: 'https://example.com/repo.git',
      ...source,
    });

  it('clones, pins to the sha over the ref, and returns the subdirectory', async () => {
    vi.mocked(cloneFromGit).mockImplementation(async (_meta, dir) => {
      writeTree(dir as string, {
        'packages/plugin/.claude-plugin/plugin.json': JSON.stringify({
          name: 'p',
          version: '1.0.0',
        }),
      });
      return 'test-commit';
    });

    writeMarketplace({ path: 'packages/plugin', ref: 'main', sha: 'abc123' });

    const result = await convertPackage(extDir, 'p', 'public');
    expect(result.config.name).toBe('p');
    // The immutable sha is preferred over the named ref when both are present.
    // 両方があるときは、名前付きの ref より不変の sha が優先される。
    // 【補足】ブランチ名（ref）は後から別のコミットを指しうるため、改ざん耐性のある sha で固定する。
    // networkPolicy（'public'）も clone 処理へ引き継がれることを確認している。
    const meta = vi.mocked(cloneFromGit).mock.calls[0][0] as {
      ref?: string;
      networkPolicy?: string;
    };
    expect(meta.ref).toBe('abc123');
    expect(meta.networkPolicy).toBe('public');
  });

  it('rejects a subdirectory that escapes the repository root', async () => {
    vi.mocked(cloneFromGit).mockResolvedValue(undefined as never);
    writeMarketplace({ path: '../../etc' });
    await expect(convertClaudePluginPackage(extDir, 'p')).rejects.toThrow(
      /escapes the repository root/,
    );
  });

  it('rejects an absolute subdirectory path', async () => {
    vi.mocked(cloneFromGit).mockResolvedValue(undefined as never);
    writeMarketplace({ path: path.resolve(path.sep, 'etc') });
    await expect(convertClaudePluginPackage(extDir, 'p')).rejects.toThrow(
      /Invalid plugin subdirectory/,
    );
  });

  it('rejects a missing subdirectory', async () => {
    vi.mocked(cloneFromGit).mockImplementation(async (_meta, dir) => {
      // The clone succeeded but does not contain the requested subdir.
      // clone は成功したが、要求されたサブディレクトリが含まれていない。
      fs.mkdirSync(path.join(dir as string, 'other'), { recursive: true });
      return 'test-commit';
    });
    writeMarketplace({ path: 'packages/missing' });
    await expect(convertClaudePluginPackage(extDir, 'p')).rejects.toThrow(
      /not found/,
    );
  });

  it('rejects a subdirectory that is a symlink escaping the clone', async () => {
    const secretDir = path.dirname(makeSecret('SKILL.md', 'secret'));
    vi.mocked(cloneFromGit).mockImplementation(async (_meta, dir) => {
      // A hostile repo commits the subdir as a symlink whose name stays inside
      // the clone but whose target escapes it.
      //
      // 日本語
      // 悪意あるリポジトリが、名前は clone 内に収まるがリンク先は外へ出るシンボリックリンクとして
      // サブディレクトリをコミットしている。
      fs.symlinkSync(secretDir, path.join(dir as string, 'sub'));
      return 'test-commit';
    });
    writeMarketplace({ path: 'sub' });

    await expect(convertClaudePluginPackage(extDir, 'p')).rejects.toThrow(
      /resolves through a symlink/,
    );
  });
});

// 【補足】source が URL 文字列の場合のテスト。大文字の 'HTTPS://' でも URL として扱うことを確認する。
describe('convertClaudePluginPackage — string URL source', () => {
  let extDir: string;

  beforeEach(() => {
    extDir = tempDir('claude-url-');
    vi.mocked(downloadFromGitHubRelease).mockReset();
    vi.mocked(cloneFromGit).mockReset();
  });

  it('treats an uppercase HTTPS:// source as a URL download, not a local path', async () => {
    // The scheme check was case-sensitive, so an uppercase URL fell through to
    // local-path handling and failed with "Plugin source not found".
    //
    // 日本語
    // 以前はスキームの判定が大文字小文字を区別していたため、大文字の URL はローカルパスの処理へ流れ、
    // "Plugin source not found" で失敗していた。
    vi.mocked(downloadFromGitHubRelease).mockImplementation(
      async (_meta, dir) => {
        writeTree(dir as string, {
          '.claude-plugin/plugin.json': JSON.stringify({
            name: 'p',
            version: '1.0.0',
          }),
        });
        return { tagName: 'v1.0.0', type: 'github-release' };
      },
    );

    writeSingleSourceMarketplace(extDir, 'HTTPS://github.com/owner/repo');

    const result = await convertPackage(extDir, 'p');
    expect(result.config.name).toBe('p');
    expect(vi.mocked(downloadFromGitHubRelease)).toHaveBeenCalled();
  });
});

// 【補足】normalizeClaudeMcpServer: Claude 形式の MCP サーバー定義を Qwen の MCPServerConfig 形式へ変換するテスト。
// Claude は type フィールドでトランスポートを選ぶが、Qwen はフィールド名で選ぶ
// （httpUrl = Streamable HTTP、url = SSE、command = stdio、tcp = WebSocket）。type は 'sdk' のみ予約済み。
describe('normalizeClaudeMcpServer', () => {
  // Cast helpers: inputs may carry Claude-only fields (`type:'http'` etc.) that
  // aren't on MCPServerConfig, and outputs are inspected as plain records.
  //
  // 日本語
  // キャスト用ヘルパー: 入力には MCPServerConfig に無い Claude 専用のフィールド（`type:'http'` など）が
  // 含まれうるので、出力は単純なレコードとして検査する。
  const norm = (raw: Record<string, unknown>): Record<string, unknown> =>
    normalizeClaudeMcpServer(raw as never) as unknown as Record<
      string,
      unknown
    >;

  it('maps Claude type:http (url) to httpUrl and drops type/url', () => {
    expect(norm({ type: 'http', url: 'https://example.com/mcp' })).toEqual({
      httpUrl: 'https://example.com/mcp',
    });
  });

  it('maps Claude type:sse (url) to url and drops type', () => {
    expect(norm({ type: 'sse', url: 'https://example.com/sse' })).toEqual({
      url: 'https://example.com/sse',
    });
  });

  it('drops type from a Claude stdio server, keeping command', () => {
    expect(norm({ type: 'stdio', command: 'node', args: ['s.js'] })).toEqual({
      command: 'node',
      args: ['s.js'],
    });
  });

  it("preserves type:'sdk' (isSdkMcpServerConfig depends on it)", () => {
    // sdk standalone, and sdk alongside a command — both must keep type:'sdk'.
    // sdk 単独の場合も、command と併用した場合も、どちらも type:'sdk' を保持しなければならない。
    expect(norm({ type: 'sdk', description: 'in-process' })).toEqual({
      type: 'sdk',
      description: 'in-process',
    });
    expect(norm({ type: 'sdk', command: 'node' })).toEqual({
      type: 'sdk',
      command: 'node',
    });
  });

  it('drops a bogus non-sdk type from a websocket (tcp) config', () => {
    // qwen reserves `type` for 'sdk' and selects websocket via the `tcp` field;
    // any stray non-sdk `type` is meaningless and is removed.
    //
    // 日本語
    // qwen は `type` を 'sdk' 専用に予約し、WebSocket は `tcp` フィールドで選ぶ。
    // 'sdk' 以外の紛れ込んだ `type` は意味が無いので削除する。
    expect(norm({ type: 'tcp', tcp: 'localhost:8000' })).toEqual({
      tcp: 'localhost:8000',
    });
  });

  it('preserves non-transport fields (headers, env, timeout)', () => {
    expect(
      norm({
        type: 'http',
        url: 'https://example.com/mcp',
        headers: { Authorization: 'Bearer x' },
        timeout: 5000,
      }),
    ).toEqual({
      httpUrl: 'https://example.com/mcp',
      headers: { Authorization: 'Bearer x' },
      timeout: 5000,
    });
  });

  it('passes through an already-Qwen-shaped config unchanged', () => {
    expect(norm({ httpUrl: 'https://example.com/mcp' })).toEqual({
      httpUrl: 'https://example.com/mcp',
    });
    expect(norm({ command: 'node', args: ['s.js'] })).toEqual({
      command: 'node',
      args: ['s.js'],
    });
  });

  it('leaves a transport-less config untouched', () => {
    expect(norm({ description: 'metadata only' })).toEqual({
      description: 'metadata only',
    });
  });
});

// 【補足】ワークフロー（拡張機能が提供する .js のワークフロー定義）の変換テスト。
// 変換後の結果を packages/core/src/agents/runtime/workflow-extension.ts の loadExtensionWorkflows() で
// 実際に読み込み、'<プラグイン名>:<ワークフロー名>' として発見できるかまで確認する。
// 検証観点: 既定ディレクトリ（workflows/）、宣言されたディレクトリ（1 階層のみ）/単一ファイル、
// プラグイン外パスやシンボリックリンクの除外、marketplace と plugin.json の宣言のマージ規則。
describe('convertClaudePluginPackage — workflows', () => {
  let testDir: string;

  beforeEach(() => {
    testDir = tempDir('claude-wf-');
    vi.mocked(downloadFromGitHubRelease).mockReset();
    vi.mocked(cloneFromGit).mockReset();
  });

  const convert = (source: string) => convertPackage(source, 'wf-plugin');
  // Two workflows sharing the basename `same.js` in different directories.
  // 別々のディレクトリにあり、同じベース名 `same.js` を持つ 2 つのワークフロー。
  const childOne =
    "export const meta = { name: 'child-one', description: 'First' };\nreturn 1;\n";
  const childTwo =
    "export const meta = { name: 'child-two', description: 'Second' };\nreturn 2;\n";

  // 【補足】wf-plugin を載せた marketplace.json を作り、プラグインのルートを返すヘルパー。
  function writePlugin(entry: PluginEntry = {}): string {
    const source = path.join(testDir, 'plugin-source');
    writeLocalMarketplace(source, 'wf-marketplace', {
      name: 'wf-plugin',
      ...entry,
    });
    return source;
  }

  // 【補足】ワークフローのファイルを書くヘルパー。本文を省略するとファイル名を name にした meta を持つ既定の内容になる。
  function writeFile(
    root: string,
    rel: string,
    body = `export const meta = { name: '${path.basename(rel, '.js')}', description: 'Test workflow' };\nreturn 1;\n`,
  ): void {
    writeTree(root, { [rel]: body });
  }

  // 【補足】変換結果を実際にワークフロー読み込み処理へ通し、発見されたワークフロー名の一覧を返す。
  async function convertedWorkflows(result: {
    convertedDir: string;
    config: { name: string; workflows?: string | string[] };
  }): Promise<string[]> {
    const workflows = await loadExtensionWorkflows(
      result.convertedDir,
      result.config,
      result.config.workflows,
    );
    return workflows.map((workflow) => workflow.name);
  }

  it('keeps the plugin workflows directory when none are declared', async () => {
    const source = writePlugin();
    writeFile(source, 'workflows/audit.js');

    const result = await convert(source);

    expect(await convertedWorkflows(result)).toEqual(['wf-plugin:audit']);
  });

  // 【補足】ワークフローのディレクトリを宣言すると、既定の workflows/ ではなくそのディレクトリの直下の .js だけを
  // 収集する（サブディレクトリの nested/ や .md は対象外）。収集したパスは config.workflows に明示される。
  it('collects one directory level and declares its preserved paths instead of the default', async () => {
    const source = writePlugin({ workflows: ['./flows'] });
    writeFile(source, 'workflows/default.js');
    writeFile(source, 'flows/deploy.js');
    writeFile(source, 'flows/nested/deeper.js');
    writeFile(source, 'flows/readme.md');

    const result = await convert(source);

    expect(result.config.workflows).toEqual(['flows/deploy.js']);
    expect(await convertedWorkflows(result)).toEqual(['wf-plugin:deploy']);
  });

  it('collects a declared single .js file', async () => {
    const source = writePlugin({ workflows: './extra/one.js' });
    writeFile(source, 'extra/one.js');

    const result = await convert(source);

    expect(result.config.workflows).toEqual(['extra/one.js']);
    expect(await convertedWorkflows(result)).toEqual(['wf-plugin:one']);
  });

  // 【補足】プラグイン外（'../outside'）を指す宣言は無視され、空の宣言として扱われる。
  it('ignores declared paths that escape the plugin', async () => {
    const source = writePlugin({ workflows: ['../outside'] });
    writeFile(testDir, 'outside/leak.js');

    const result = await convert(source);

    expect(result.config.workflows).toEqual([]);
    expect(await convertedWorkflows(result)).toEqual([]);
  });

  // 【補足】宣言したディレクトリ内でもプラグイン外を指すシンボリックリンクのファイルは収集しない。
  it.skipIf(process.platform === 'win32')(
    'skips symlinked files inside a declared directory',
    async () => {
      const source = writePlugin({ workflows: ['./flows'] });
      writeFile(source, 'flows/real.js');
      writeFile(testDir, 'outside/leak.js');
      fs.symlinkSync(
        path.join(testDir, 'outside', 'leak.js'),
        path.join(source, 'flows', 'leak.js'),
      );

      const result = await convert(source);

      expect(await convertedWorkflows(result)).toEqual(['wf-plugin:real']);
    },
  );

  it.each([
    {
      workflows: ['./first', './second'],
      expected: ['wf-plugin:child-one', 'wf-plugin:child-two'],
    },
    { workflows: './first', expected: ['wf-plugin:child-one'] },
    { workflows: [], expected: [] },
    { workflows: undefined, expected: ['wf-plugin:from-plugin'] },
    // `null` reads as undeclared, so the plugin's own declaration stands.
    // `null` は未宣言とみなすので、プラグイン自身の宣言が有効になる。
    {
      workflows: null as unknown as undefined,
      expected: ['wf-plugin:from-plugin'],
    },
    // 【補足】マージ規則のまとめ: マーケットプレイス側の宣言があればそれが優先（空配列 [] も「なし」と明示した扱い）。
    // undefined/null なら plugin.json の宣言（./plugin-flows）が使われる。
  ])(
    'merges marketplace workflows $workflows with plugin.json',
    async ({ workflows, expected }) => {
      const source = writePlugin({ workflows });
      writeFile(
        source,
        '.claude-plugin/plugin.json',
        JSON.stringify({
          name: 'wf-plugin',
          version: '1.0.0',
          workflows: './plugin-flows',
        }),
      );
      writeFile(source, 'plugin-flows/from-plugin.js');
      writeFile(source, 'workflows/default.js');
      writeFile(source, 'first/same.js', childOne);
      writeFile(source, 'second/same.js', childTwo);

      const result = await convert(source);

      expect(await convertedWorkflows(result)).toEqual(expected);
    },
  );

  // 【補足】同じファイル名 same.js が別ディレクトリにあっても上書きし合わず、相対パスを保ってコピーされ、
  // qwen-extension.json の workflows にも同じパスが書かれることを確認する。
  it('preserves distinct workflows with the same basename through conversion and discovery', async () => {
    const source = writePlugin({ workflows: ['./first', './second'] });
    writeFile(source, 'first/same.js', childOne);
    writeFile(source, 'second/same.js', childTwo);

    const result = await convert(source);

    expect(result.config.workflows).toEqual([
      'first/same.js',
      'second/same.js',
    ]);
    expect(await convertedWorkflows(result)).toEqual([
      'wf-plugin:child-one',
      'wf-plugin:child-two',
    ]);
    expect(
      fs.readFileSync(path.join(result.convertedDir, 'first/same.js'), 'utf8'),
    ).toBe(childOne);
    expect(
      fs.readFileSync(path.join(result.convertedDir, 'second/same.js'), 'utf8'),
    ).toBe(childTwo);
    expect(
      JSON.parse(
        fs.readFileSync(
          path.join(result.convertedDir, 'qwen-extension.json'),
          'utf8',
        ),
      ).workflows,
    ).toEqual(result.config.workflows);
  });

  // 【補足】commands を './other' に付け替えたため commands/ ディレクトリは通常コピーされないが、
  // その中で宣言されたワークフロー（commands/child.js）は個別に復元されることを確認する。
  it('restores declared workflow files inside a remapped resource directory', async () => {
    const source = writePlugin({
      commands: './other',
      workflows: './commands/child.js',
    });
    writeFile(source, 'commands/child.js');
    writeFile(source, 'other/command.md', 'A command');

    const result = await convert(source);

    expect(await convertedWorkflows(result)).toEqual(['wf-plugin:child']);
  });

  // 【補足】workflows: [] と明示した場合は、既定の workflows/ ディレクトリも有効にならない。
  it('keeps an explicit empty declaration from enabling the default directory', async () => {
    const source = writePlugin({ workflows: [] });
    writeFile(source, 'workflows/default.js');

    const result = await convert(source);

    expect(result.config.workflows).toEqual([]);
    expect(await convertedWorkflows(result)).toEqual([]);
  });

  // 【補足】プラグイン内を指すシンボリックリンクは、リンクではなく通常ファイル（実体）としてコピーされる。
  it.skipIf(process.platform === 'win32')(
    'copies an in-plugin symlink in a declared directory as a regular file',
    async () => {
      const source = writePlugin({ workflows: ['./flows'] });
      writeFile(source, 'shared/linked.js');
      fs.mkdirSync(path.join(source, 'flows'), { recursive: true });
      fs.symlinkSync(
        path.join(source, 'shared', 'linked.js'),
        path.join(source, 'flows', 'linked.js'),
      );

      const result = await convert(source);

      expect(result.config.workflows).toEqual(['flows/linked.js']);
      expect(
        fs
          .lstatSync(path.join(result.convertedDir, 'flows', 'linked.js'))
          .isSymbolicLink(),
      ).toBe(false);
      expect(await convertedWorkflows(result)).toEqual(['wf-plugin:linked']);
    },
  );

  // 【補足】workflows: null は未宣言扱いになり、既定の workflows/ ディレクトリが使われる。
  it('treats a null workflows declaration as undeclared', async () => {
    const source = writePlugin({ workflows: null as unknown as string[] });
    writeFile(source, 'workflows/default.js');

    const result = await convert(source);

    expect(result.config.workflows).toBeUndefined();
    expect(await convertedWorkflows(result)).toEqual(['wf-plugin:default']);
  });
});
