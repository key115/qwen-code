/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: pluginOperations.ts のプラグイン操作関数を検証する。
// - installLocalPluginOp(): ローカルディレクトリをプラグインとしてインストール（キャッシュへコピーし記録）
// - uninstallPluginOp() / updatePluginOp() / installPluginOp(): アンインストール・更新・マーケットプレイス経由のインストール
// インストール記録（installed_plugins）の読み書きやキャッシュパスはモックにし、実ファイルのコピー（cp）も
// 偽物にして、「どのディレクトリをプラグインと認めるか」「どの情報で記録するか」の判定ロジックに集中している。
// BRAND_PLUGIN_META_DIR はマニフェスト plugin.json を置くディレクトリ名（ブランドごとに異なる）。

import { BRAND_PLUGIN_META_DIR } from '../../config/brand.js';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, mkdir, symlink, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

// ---------------------------------------------------------------------------
// Module mocks (must be hoisted before imports)
// （モジュールのモック。vi.mock は import より前に巻き上げ（hoist）られて適用される）
// ---------------------------------------------------------------------------

// 【補足】インストール記録の追加・削除・取得を偽物にする。既定は「何もインストールされていない」。
vi.mock('./installedPluginsManager.js', () => ({
  addPluginInstallation: vi.fn(),
  removePluginInstallation: vi.fn(),
  getPluginInstallationsFresh: vi.fn().mockReturnValue([]),
  isPluginInstalled: vi.fn().mockReturnValue(false),
}));

// 【補足】キャッシュの保存先を /fake-cache/<名前>/<バージョン> という固定の偽パスにする。
vi.mock('../pluginDirectories.js', () => ({
  getVersionedCachePath: vi.fn(
    (_mp: string, name: string, version: string) =>
      `/fake-cache/${name}/${version}`,
  ),
  deletePluginDataDir: vi.fn(),
}));

vi.mock('../cacheUtils.js', () => ({
  markPluginVersionOrphaned: vi.fn(),
}));

vi.mock('../pluginTreeCopy.js', () => ({
  copyPluginTree: vi.fn().mockResolvedValue({
    rewrittenSymlinks: 0,
    materializedSymlinks: 0,
    skippedSymlinks: 0,
  }),
}));

// cp is the expensive part — mock it out so tests don't do real file copies
// cp（コピー）は重い処理なので、実際のファイルコピーをしないようモックにする。
// 【補足】rm は本物の動作のままスパイ化し（vi.fn(actual.rm)）、呼び出し順序の検証に使う。
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    cp: vi.fn().mockResolvedValue(undefined),
    rm: vi.fn(actual.rm),
  };
});

// ---------------------------------------------------------------------------
// Import SUT after mocks are set up
// （モック設定後にテスト対象 SUT（System Under Test）を import する）
// ---------------------------------------------------------------------------

import {
  installLocalPluginOp,
  installPluginOp,
  uninstallPluginOp,
  updatePluginOp,
} from './pluginOperations.js';
import type { LoadedPlugin } from '../types.js';

// ---------------------------------------------------------------------------
// Helpers
// （ヘルパー関数）
// ---------------------------------------------------------------------------

/** Create a temp dir and return its path. Cleaned up in afterEach. */
// 日本語: 一時ディレクトリを作ってそのパスを返す。afterEach で削除される。
async function makeTmpDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'test-test-'));
}

/**
 * Write a minimal plugin into `dir` with a `skills/` subdirectory
 * (the simplest convention content).
 *
 * 日本語
 * `dir` に `skills/` サブディレクトリを持つ最小のプラグインを書き込む
 * （規約に沿ったコンテンツとして最も単純なもの）。
 */
async function writeSkillsDir(dir: string): Promise<void> {
  const skillsDir = join(dir, 'skills');
  await mkdir(skillsDir, { recursive: true });
  await writeFile(join(skillsDir, 'hello.md'), '# Hello skill\n/hello Hello');
}

/**
 * Write a minimal workflow-only plugin content directory.
 *
 * 日本語
 * ワークフロー（workflows/）だけを持つ最小のプラグインを書き込む。
 */
async function writeWorkflowsDir(dir: string): Promise<void> {
  const workflowsDir = join(dir, 'workflows');
  await mkdir(workflowsDir, { recursive: true });
  await writeFile(
    join(workflowsDir, 'audit.js'),
    'export const meta = { name: "audit", description: "Audit workflow" };\nreturn { ok: true };\n',
  );
}

/**
 * Write a minimal `.mcp.json` into `dir`.
 *
 * 日本語
 * `dir` に最小の `.mcp.json`（MCP サーバー定義）を書き込む。
 */
async function writeMcpJson(dir: string): Promise<void> {
  await writeFile(
    join(dir, '.mcp.json'),
    JSON.stringify({ mcpServers: { 'test-server': { command: 'node', args: ['index.js'] } } }),
  );
}

// 【補足】読み込み済みプラグイン（LoadedPlugin）の偽データを作る。dependencies を渡すと
// マニフェストに依存プラグインを持たせられる（依存関係の警告テスト用）。
// `...(条件 ? {...} : {})` は条件付きでプロパティを追加するスプレッド構文の定番パターン。
function makeLoadedPlugin(
  name: string,
  source: string,
  dependencies: string[] = [],
): LoadedPlugin {
  return {
    name,
    source,
    repository: source,
    path: `/plugins/${name}`,
    enabled: true,
    manifest: {
      name,
      version: '1.0.0',
      ...(dependencies.length > 0 ? { dependencies } : {}),
    },
  } as LoadedPlugin;
}

// ---------------------------------------------------------------------------
// Tests
// （テスト本体）
// ---------------------------------------------------------------------------

// 【補足】ローカルインストールの判定ルール（このテスト群から読み取れる仕様）:
// - 指定ディレクトリ自体がプラグインルート。skills/・workflows/・.mcp.json・hooks/hooks.json などの
//   規約コンテンツが直下にあればプラグインと認める（flat 形式）
// - 1.0.0 のようなバージョン名サブディレクトリの自動検出はもう行わない
// - バージョンは plugin.json の version、無ければ 'local'。ID は「名前@local」
// 戻り値 result は ok で分岐する判別可能ユニオン（discriminated union）。`if (!result.ok) return;` の後は
// TypeScript が成功側の型に絞り込む（型ガード）ため result.pluginId などに安全にアクセスできる。
describe('installLocalPluginOp', () => {
  const cleanupDirs: string[] = [];

  async function tmp(): Promise<string> {
    const d = await makeTmpDir();
    cleanupDirs.push(d);
    return d;
  }

  afterEach(async () => {
    for (const d of cleanupDirs.splice(0)) {
      await rm(d, { recursive: true, force: true });
    }
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  // -------------------------------------------------------------------------
  // Flat format — success cases
  // （flat 形式: 成功ケース）
  // -------------------------------------------------------------------------

  it('installs a flat plugin with skills/', async () => {
    const dir = await tmp();
    await writeSkillsDir(dir);

    const { addPluginInstallation } = await import(
      './installedPluginsManager.js'
    );

    const result = await installLocalPluginOp(dir, 'user');

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.pluginId).toMatch(/@local$/);
    expect(result.installPath).toContain('local');
    expect(result.marketplace).toBe('local');
    // Version must be 'local' for flat format
    // flat 形式（マニフェスト無し）ではバージョンは 'local' でなければならない
    expect(addPluginInstallation).toHaveBeenCalledWith(
      result.pluginId,
      expect.objectContaining({ version: 'local' }),
    );
  });

  it('installs a flat plugin with .mcp.json', async () => {
    const dir = await tmp();
    await writeMcpJson(dir);

    const result = await installLocalPluginOp(dir, 'user');

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.marketplace).toBe('local');
  });

  it('installs a flat plugin with workflows/', async () => {
    const dir = await tmp();
    await writeWorkflowsDir(dir);

    const result = await installLocalPluginOp(dir, 'user');

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.marketplace).toBe('local');
  });

  // -------------------------------------------------------------------------
  // Flat format — failure cases
  // （flat 形式: 失敗ケース）
  // -------------------------------------------------------------------------

  it('rejects an empty directory', async () => {
    const dir = await tmp();

    const result = await installLocalPluginOp(dir, 'user');

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.type).toBe('generic-error');
    expect('error' in result.error && result.error.error).toMatch(
      /No plugin content found/,
    );
  });

  it('rejects a directory with only non-convention subdirs', async () => {
    const dir = await tmp();
    await mkdir(join(dir, 'docs'), { recursive: true });
    await writeFile(join(dir, 'docs', 'readme.md'), '# readme');

    const result = await installLocalPluginOp(dir, 'user');

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect('error' in result.error && result.error.error).toMatch(
      /No plugin content found/,
    );
  });

  it('rejects a directory with subdirs named non-semver (e.g. "latest")', async () => {
    const dir = await tmp();
    const sub = join(dir, 'latest');
    await writeSkillsDir(sub);

    const result = await installLocalPluginOp(dir, 'user');

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect('error' in result.error && result.error.error).toMatch(
      /No plugin content found/,
    );
  });

  it('rejects two-level deep nesting (only scans one level)', async () => {
    const dir = await tmp();
    const deep = join(dir, 'sub', '1.0.0');
    await writeSkillsDir(deep);

    const result = await installLocalPluginOp(dir, 'user');

    // 'sub' is not semver → no candidates → "No plugin content found"
    // 'sub' はセマンティックバージョン（semver）ではない → 候補なし → "No plugin content found"
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect('error' in result.error && result.error.error).toMatch(
      /No plugin content found/,
    );
  });

  // -------------------------------------------------------------------------
  // Version subdirectories are no longer supported — directory is the root
  // （バージョン名のサブディレクトリはもうサポートしない。指定ディレクトリ自体がルート）
  // -------------------------------------------------------------------------

  it('rejects a single semver subdirectory at root (no longer auto-detected)', async () => {
    const dir = await tmp();
    const vDir = join(dir, '1.0.0');
    await writeSkillsDir(vDir);

    const result = await installLocalPluginOp(dir, 'user');

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect('error' in result.error && result.error.error).toMatch(
      /No plugin content found/,
    );
  });

  it('rejects multiple semver subdirectories at root (no longer auto-detected)', async () => {
    const dir = await tmp();
    await writeSkillsDir(join(dir, '1.0.0'));
    await writeSkillsDir(join(dir, '2.0.0'));

    const result = await installLocalPluginOp(dir, 'user');

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect('error' in result.error && result.error.error).toMatch(
      /No plugin content found/,
    );
  });

  // -------------------------------------------------------------------------
  // Version comes from the manifest, not the directory layout
  // （バージョンはディレクトリ構成ではなくマニフェストから決まる）
  // -------------------------------------------------------------------------

  it('uses manifest version for a flat plugin', async () => {
    const dir = await tmp();
    await writeSkillsDir(dir);
    await mkdir(join(dir, BRAND_PLUGIN_META_DIR), { recursive: true });
    await writeFile(
      join(dir, BRAND_PLUGIN_META_DIR, 'plugin.json'),
      JSON.stringify({ name: 'my-plugin', version: '2.1.0', displayName: '中文插件' }),
    );

    const { addPluginInstallation } = await import(
      './installedPluginsManager.js'
    );

    const result = await installLocalPluginOp(dir, 'user');

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.pluginId).toBe('my-plugin@local');
    expect(addPluginInstallation).toHaveBeenCalledWith(
      result.pluginId,
      expect.objectContaining({ version: '2.1.0', displayName: '中文插件' }),
    );
  });

  // 【補足】同じバージョンのキャッシュが既にあると古いファイルが残るため、コピー（cp）の前に
  // そのパスを削除（rm）していることを、呼び出し順序（toHaveBeenCalledBefore）で確認する。
  it('clears a same-version cache path before copying new content', async () => {
    const dir = await tmp();
    await writeSkillsDir(dir);
    await mkdir(join(dir, BRAND_PLUGIN_META_DIR), { recursive: true });
    await writeFile(
      join(dir, BRAND_PLUGIN_META_DIR, 'plugin.json'),
      JSON.stringify({ name: 'replace-me', version: '1.0.0' }),
    );

    const fsPromises = await import('node:fs/promises');
    await installLocalPluginOp(dir, 'user');

    expect(fsPromises.rm).toHaveBeenCalledWith(
      '/fake-cache/replace-me/1.0.0',
      { recursive: true, force: true },
    );
    expect(fsPromises.rm).toHaveBeenCalledBefore(
      vi.mocked(fsPromises.cp),
    );
  });

  // 【補足】プラグイン内を指すシンボリックリンク（AGENTS.md → CLAUDE.md）は、cp の dereference: true で
  // リンク先の実体としてコピーされる。cp に渡された filter 関数を直接呼んで、このリンクが許可（true）されることを確認する。
  it.skipIf(process.platform === 'win32')(
    'materializes a contained top-level symlink during the cache copy',
    async () => {
    const dir = await tmp();
    await writeSkillsDir(dir);
    await writeFile(join(dir, 'CLAUDE.md'), '# Instructions');
    const linkPath = join(dir, 'AGENTS.md');
    await symlink('CLAUDE.md', linkPath);

    const fsPromises = await import('node:fs/promises');
    await installLocalPluginOp(dir, 'user');

    const copyOptions = vi.mocked(fsPromises.cp).mock.calls[0]?.[2];
    expect(copyOptions?.dereference).toBe(true);
    expect(await copyOptions?.filter?.(linkPath, '/unused')).toBe(true);
    },
  );

  // 【補足】プラグイン外を指すリンクと、自分自身（'.'）を指して再帰するリンクは filter で除外（false）される。
  // 外部ファイルの持ち込みや無限コピーを防ぐため。
  it.skipIf(process.platform === 'win32')(
    'skips top-level symlinks that escape or recurse into the source',
    async () => {
    const dir = await tmp();
    await writeSkillsDir(dir);
    const outsidePath = join(await tmp(), 'outside.md');
    await writeFile(outsidePath, 'outside');
    const outsideLink = join(dir, 'outside-link');
    const recursiveLink = join(dir, 'recursive-link');
    await symlink(outsidePath, outsideLink);
    await symlink('.', recursiveLink);

    const fsPromises = await import('node:fs/promises');
    await installLocalPluginOp(dir, 'user');

    const copyOptions = vi.mocked(fsPromises.cp).mock.calls[0]?.[2];
    expect(await copyOptions?.filter?.(outsideLink, '/unused')).toBe(false);
    expect(await copyOptions?.filter?.(recursiveLink, '/unused')).toBe(false);
    },
  );

  it('falls back to version "local" when the manifest omits version', async () => {
    const dir = await tmp();
    await writeSkillsDir(dir);
    await mkdir(join(dir, BRAND_PLUGIN_META_DIR), { recursive: true });
    await writeFile(
      join(dir, BRAND_PLUGIN_META_DIR, 'plugin.json'),
      JSON.stringify({ name: 'my-plugin' }),
    );

    const { addPluginInstallation } = await import(
      './installedPluginsManager.js'
    );

    const result = await installLocalPluginOp(dir, 'user');

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(addPluginInstallation).toHaveBeenCalledWith(
      result.pluginId,
      expect.objectContaining({ version: 'local' }),
    );
  });

  // -------------------------------------------------------------------------
  // hooks-only plugin (covers hasPluginContent's hooksConfig branch)
  // （フックだけのプラグイン。hasPluginContent の hooksConfig 分岐をカバーする）
  // -------------------------------------------------------------------------

  it('accepts a plugin whose only content is hooks/hooks.json', async () => {
    const dir = await tmp();
    await mkdir(join(dir, 'hooks'), { recursive: true });
    await writeFile(
      join(dir, 'hooks', 'hooks.json'),
      JSON.stringify({
        hooks: {
          UserPromptSubmit: [
            { hooks: [{ type: 'command', command: 'echo hi' }] },
          ],
        },
      }),
    );

    const result = await installLocalPluginOp(dir, 'user');

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.marketplace).toBe('local');
  });

  // -------------------------------------------------------------------------
  // Version-named directory installed directly — basename becomes the name
  // （バージョン名のディレクトリを直接指定した場合。ディレクトリ名がそのままプラグイン名になる）
  // -------------------------------------------------------------------------

  it('accepts installing a version-named dir directly when no manifest is present', async () => {
    // The derived plugin name comes from the basename verbatim; a manifest.name
    // (when present) still takes precedence in the loader.
    // 導出されるプラグイン名はディレクトリ名（basename）そのまま。ただし manifest.name があれば
    // ローダーではそちらが優先される。
    const root = await tmp();
    const pluginDir = join(root, 'context7');
    const versionDir = join(pluginDir, '1.0.0');
    await writeSkillsDir(versionDir);

    const result = await installLocalPluginOp(versionDir, 'user');

    expect(result.ok).toBe(true);
  });

  // -------------------------------------------------------------------------
  // Invalid plugin name
  // （不正なプラグイン名）
  // -------------------------------------------------------------------------

  it('rejects a directory whose name is only dots', async () => {
    const parent = await tmp();
    const dotsDir = join(parent, '...');
    await mkdir(dotsDir);
    await writeSkillsDir(dotsDir);

    const result = await installLocalPluginOp(dotsDir, 'user');

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.type).toBe('generic-error');
    if (result.error.type !== 'generic-error') return;
    expect(result.error.error).toMatch(/Invalid plugin directory name/);
  });

  it('accepts a directory whose basename is non-ASCII', async () => {
    const parent = await tmp();
    const cnDir = join(parent, '中文插件');
    await writeSkillsDir(cnDir);

    const result = await installLocalPluginOp(cnDir, 'user');

    expect(result.ok).toBe(true);
  });

  // -------------------------------------------------------------------------
  // Path precheck (non-existent / non-directory)
  // （パスの事前チェック: 存在しない / ディレクトリでない）
  // -------------------------------------------------------------------------

  it('rejects a path that does not exist', async () => {
    const parent = await tmp();
    const missing = join(parent, 'nope');

    const result = await installLocalPluginOp(missing, 'user');

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.type).toBe('generic-error');
    if (result.error.type !== 'generic-error') return;
    expect(result.error.error).toMatch(/Directory not found:/);
  });

  it('rejects a path that exists but is not a directory', async () => {
    const parent = await tmp();
    const file = join(parent, 'plugin.txt');
    await writeFile(file, 'not a plugin');

    const result = await installLocalPluginOp(file, 'user');

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.type).toBe('generic-error');
    if (result.error.type !== 'generic-error') return;
    expect(result.error.error).toMatch(/Not a directory:/);
  });
});

// 【補足】describe 名は uninstallPluginOp だが、更新（updatePluginOp）とインストール（installPluginOp）の
// 安全性チェックもここにまとめられている。
describe('uninstallPluginOp', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // 【補足】他の有効なプラグイン（consumer）が依存していてもアンインストールは止めない。
  // 代わりに依存元の一覧（reverseDependents）を返し、呼び出し側が警告表示できるようにする。
  it('allows uninstall when enabled plugins depend on the target and returns a warning list', async () => {
    const { getPluginInstallationsFresh, removePluginInstallation } = await import(
      './installedPluginsManager.js'
    );

    vi.mocked(getPluginInstallationsFresh).mockReturnValue([
      {
        scope: 'user',
        installPath: '/cache/provider',
        version: '1.0.0',
        installedAt: '2026-01-01T00:00:00.000Z',
      },
    ]);
    vi.mocked(removePluginInstallation).mockReturnValue(true);

    const result = await uninstallPluginOp('provider@mp', 'user', {
      loadedPlugins: [
        makeLoadedPlugin('consumer', 'mp', ['provider']),
        makeLoadedPlugin('provider', 'mp'),
      ],
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.reverseDependents).toEqual(['consumer@mp']);
    expect(removePluginInstallation).toHaveBeenCalledWith(
      'provider@mp',
      'user',
      undefined,
    );
  });

  // 【補足】企業管理（managed スコープ）のインストール記録が 1 つでもある ID は、どのスコープ指定でも
  // アンインストールを拒否する。この関数を「必ず通る関所（chokepoint）」として管理対象を守る。
  it('refuses to uninstall any pluginId with a managed entry (chokepoint)', async () => {
    const { getPluginInstallationsFresh, removePluginInstallation } = await import(
      './installedPluginsManager.js'
    );
    vi.mocked(getPluginInstallationsFresh).mockReturnValue([
      {
        scope: 'managed',
        installPath: '/cache/foo/1.0.0',
        version: '1.0.0',
        orgId: 'acme',
        userVisible: true,
        userCanDisable: false,
        fileHash: 'sha256:abc',
        fileSize: 1,
      },
    ]);
    vi.mocked(removePluginInstallation).mockReturnValue(true);

    const result = await uninstallPluginOp(
      'foo@qoder-enterprise-acme',
      'user',
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBeDefined();
    expect(removePluginInstallation).not.toHaveBeenCalled();
  });

  // 【補足】更新時はキャッシュではなく最新のインストール記録を読み直し、無ければ更新しない
  // （消えたプラグインを更新で復活させてしまう競合を防ぐ）。
  it('refuses to update a plugin that is no longer installed', async () => {
    const { getPluginInstallationsFresh } = await import(
      './installedPluginsManager.js'
    );
    // Another process uninstalled it; the fresh read reflects that.
    // 別プロセスがアンインストール済みで、最新の読み込み結果にそれが反映されている状況。
    vi.mocked(getPluginInstallationsFresh).mockReturnValue([]);

    const { addPluginInstallation } = await import(
      './installedPluginsManager.js'
    );
    const result = await updatePluginOp('gone@mp', 'user');

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(addPluginInstallation).not.toHaveBeenCalled();
  });

  // 【補足】呼び出し元（ホストアプリ）が渡す除外判定 getPluginExclusionReason が理由を返したら、
  // インストール記録の読み書きより前に失敗として返す。
  it('rejects a plugin using the supplied exclusion before reading or writing installations', async () => {
    const { getPluginInstallationsFresh, addPluginInstallation } = await import(
      './installedPluginsManager.js'
    );
    const result = await installPluginOp('host-owned@host-market', 'user', {
      getPluginExclusionReason: () => 'Excluded by the host',
    });
    expect(result).toEqual({
      ok: false,
      error: {
        type: 'generic-error',
        source: 'install',
        plugin: 'host-owned@host-market',
        error: 'Excluded by the host',
      },
    });
    expect(getPluginInstallationsFresh).not.toHaveBeenCalled();
    expect(addPluginInstallation).not.toHaveBeenCalled();
  });

  // 【補足】'host-owned' のようにマーケットプレイス名なしで指定された場合、マーケットプレイスを検索して
  // 'host-owned@host-market' に解決した後でもう一度除外判定を行う。解決前の名前だけで判定すると
  // 除外をすり抜けてキャッシュへコピーされてしまうため。除外判定が 2 回（解決前・解決後）呼ばれることも確認する。
  // vi.spyOn で本物の getPluginById を一時的に差し替え、finally で必ず元に戻している。
  it('checks the resolved ID before caching an unqualified marketplace plugin', async () => {
    const marketplaces = await import('./marketplaceManager.js');
    const { addPluginInstallation } = await import(
      './installedPluginsManager.js'
    );
    const lookup = vi
      .spyOn(marketplaces, 'getPluginById')
      .mockResolvedValueOnce({
        entry: {
          name: 'host-owned',
          source: '/market/plugins/host-owned',
          strict: true,
        },
        marketplaceName: 'host-market',
        marketplaceSource: { source: 'directory', path: '/market' },
        marketplaceInstallLocation: '/market',
      });
    const exclusion = vi.fn((id: string) =>
      id === 'host-owned@host-market' ? 'Excluded by the host' : undefined,
    );
    try {
      const result = await installPluginOp('host-owned', 'user', {
        getPluginExclusionReason: exclusion,
      });
      expect(result).toEqual({
        ok: false,
        error: {
          type: 'generic-error',
          source: 'install',
          plugin: 'host-owned@host-market',
          error: 'Excluded by the host',
        },
      });
      expect(exclusion.mock.calls.map(([id]) => id)).toEqual([
        'host-owned',
        'host-owned@host-market',
      ]);
      expect(addPluginInstallation).not.toHaveBeenCalled();
      const fs = await import('node:fs/promises');
      expect(fs.cp).not.toHaveBeenCalled();
    } finally {
      lookup.mockRestore();
    }
  });
});

// ---------------------------------------------------------------------------
// hasPluginContent (indirectly tested via installLocalPluginOp above,
// but we add a few direct edge cases via the empty-dir check)
// （hasPluginContent は上の installLocalPluginOp 経由で間接的にテストされているが、
// 空ディレクトリのチェックを通じていくつか直接の境界ケースも追加している）
// 【補足】【注意: 実装との差異】この見出しの直後の describe は hasPluginContent ではなく、
// スコープ別のインストールオプション（projectPath）を検証している。
// ---------------------------------------------------------------------------

describe('installLocalPluginOp – scoped install options', () => {
  const cleanupDirs: string[] = [];

  afterEach(async () => {
    for (const d of cleanupDirs.splice(0)) {
      await rm(d, { recursive: true, force: true });
    }
  });

  // 【補足】プロジェクトスコープでは、どのプロジェクト用のインストールかを projectPath として記録する。
  it('passes projectPath to installEntry for project scope', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'test-test-'));
    cleanupDirs.push(dir);
    await writeSkillsDir(dir);

    const { addPluginInstallation } = await import(
      './installedPluginsManager.js'
    );

    await installLocalPluginOp(dir, 'project', {
      projectPath: '/my/project',
    });

    expect(addPluginInstallation).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ projectPath: '/my/project', scope: 'project' }),
    );
  });

  // 【補足】ユーザースコープ（全プロジェクト共通）では projectPath は undefined。
  it('does not set projectPath for user scope', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'test-test-'));
    cleanupDirs.push(dir);
    await writeSkillsDir(dir);

    const { addPluginInstallation } = await import(
      './installedPluginsManager.js'
    );

    await installLocalPluginOp(dir, 'user');

    expect(addPluginInstallation).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ scope: 'user', projectPath: undefined }),
    );
  });
});
