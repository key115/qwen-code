/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: marketplaceManager.ts（プラグインのカタログ＝マーケットプレイスの管理）のテスト。
// 取得元としてローカルディレクトリ（source: 'directory'）を使い、ネットワークなしで次を検証する:
//   - 追加時に marketplace.json 内の name を登録名として使うこと、同じ取得元の二重登録の扱い
//   - known_marketplaces.json（登録一覧）の古いキーの正規化、取得元の同一性判定（キー順に依存しない）
//   - マーケットプレイス削除時の、そこからインストールしたプラグイン記録の後始末
//   - 相対パスのプラグイン取得元を絶対パスへ正規化すること、refresh・取得元差し替え失敗時のロールバック
//   - resolveSubPathManifestPath(): サブパス指定からマニフェストファイルの場所を決める規則
// 環境変数 ENV_PLUGIN_CACHE_DIR を一時ディレクトリへ向け、実際のユーザー環境に影響しないようにしている。
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  mkdtemp,
  mkdir,
  readFile,
  readlink,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, isAbsolute } from 'node:path';

import { BRAND_PLUGIN_META_DIR, ENV_PLUGIN_CACHE_DIR } from '../../config/brand.js';
import {
  addMarketplaceSourceFromSource,
  addMarketplaceSource,
  clearMarketplacesCache,
  getMarketplace,
  getPluginById,
  loadKnownMarketplacesConfig,
  refreshMarketplace,
  replaceMarketplaceSource,
  removeMarketplaceSource,
  resolveSubPathManifestPath,
  saveKnownMarketplacesConfig,
} from './marketplaceManager.js';
import {
  addPluginInstallation,
  invalidateInstalledPluginsCache,
  loadInstalledPluginsFromDisk,
} from './installedPluginsManager.js';
const tmpDirs: string[] = [];

// 【補足】プラグインのホームディレクトリを一時ディレクトリに切り替え、関連キャッシュをクリアするヘルパー。
// vi.stubEnv で設定した環境変数は vitest が自動で戻す（config 依存）【推測】。
async function useTempPluginHome(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'test-marketplace-test-'));
  tmpDirs.push(dir);
  vi.stubEnv(ENV_PLUGIN_CACHE_DIR, dir);
  clearMarketplacesCache();
  invalidateInstalledPluginsCache();
  return dir;
}

// 【補足】dir/.claude-plugin/marketplace.json を書き、最小構成のマーケットプレイスを作る。
// version を渡すと metadata.version に入る（refresh 後に中身が変わったかの判定に使う）。
async function writeMarketplace(
  dir: string,
  name: string,
  version?: string,
): Promise<void> {
  const manifestDir = join(dir, '.claude-plugin');
  await mkdir(manifestDir, { recursive: true });
  await writeFile(
    join(manifestDir, 'marketplace.json'),
    JSON.stringify({
      name,
      owner: { name: 'Test Owner' },
      plugins: [],
      metadata: version ? { version } : undefined,
    }),
  );
}

// 【補足】プラグイン取得元を相対パス（./plugins/<名前>）で書いたマーケットプレイスと、その参照先の
// プラグインディレクトリ（plugin.json 付き）を作る。相対パス→絶対パス正規化のテストで使う。
async function writeMarketplaceWithRelativePlugin(
  dir: string,
  name: string,
  pluginName: string,
): Promise<string> {
  const manifestDir = join(dir, '.claude-plugin');
  await mkdir(manifestDir, { recursive: true });
  const relativeSource = `./plugins/${pluginName}`;
  await writeFile(
    join(manifestDir, 'marketplace.json'),
    JSON.stringify({
      name,
      owner: { name: 'Test Owner' },
      plugins: [
        {
          name: pluginName,
          source: relativeSource,
        },
      ],
    }),
  );
  // Materialize the plugin directory referenced by the relative source.
  // 相対パスの取得元が参照するプラグインディレクトリを実際に作成する。
  const pluginDir = join(dir, 'plugins', pluginName);
  await mkdir(join(pluginDir, '.claude-plugin'), { recursive: true });
  await writeFile(
    join(pluginDir, '.claude-plugin', 'plugin.json'),
    JSON.stringify({ name: pluginName, version: '1.0.0' }),
  );
  return relativeSource;
}

afterEach(async () => {
  clearMarketplacesCache();
  invalidateInstalledPluginsCache();
  for (const dir of tmpDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe('marketplaceManager', () => {
  // 【補足】ディレクトリを取得元に追加すると、marketplace.json の name（team-market）で登録され、
  // <ホーム>/marketplaces/team-market/ にコピー（実体化 materialize）されることを確認。
  // 同じ取得元をもう一度追加すると alreadyMaterialized: true（既に取り込み済み）になる。
  it('adds a marketplace using the name declared by marketplace.json', async () => {
    const pluginHome = await useTempPluginHome();
    const sourceDir = await mkdtemp(join(tmpdir(), 'test-marketplace-src-'));
    tmpDirs.push(sourceDir);
    await writeMarketplace(sourceDir, 'team-market');

    const result = await addMarketplaceSourceFromSource({
      source: 'directory',
      path: sourceDir,
    });

    expect(result).toMatchObject({
      name: 'team-market',
      alreadyMaterialized: false,
      resolvedSource: { source: 'directory', path: sourceDir },
    });
    expect(loadKnownMarketplacesConfig()['team-market']).toMatchObject({
      source: { source: 'directory', path: sourceDir },
      installLocation: join(pluginHome, 'marketplaces', 'team-market'),
    });
    await expect(
      readFile(
        join(
          pluginHome,
          'marketplaces',
          'team-market',
          '.claude-plugin',
          'marketplace.json',
        ),
        'utf-8',
      ),
    ).resolves.toContain('"team-market"');

    const duplicate = await addMarketplaceSourceFromSource({
      source: 'directory',
      path: sourceDir,
    });
    expect(duplicate.alreadyMaterialized).toBe(true);
    expect(duplicate.name).toBe('team-market');
  });

  // 【補足】取得元ディレクトリ内のシンボリックリンク（plugins/linked → ../shared）をコピーするとき、
  // リンク先を絶対パスにせず相対のまま保つことで、コピー（キャッシュ）が元ディレクトリから独立することを検証。
  // 元ディレクトリを消してもキャッシュ内のリンクからファイルが読めればよい。
  // Windows はシンボリックリンク作成に権限が要るため skipIf で除外している。
  it.skipIf(process.platform === 'win32')(
    'keeps cached directory marketplaces independent from internal symlink sources',
    async () => {
      const pluginHome = await useTempPluginHome();
      const sourceDir = await mkdtemp(join(tmpdir(), 'test-marketplace-src-'));
      tmpDirs.push(sourceDir);
      await writeMarketplace(sourceDir, 'team-market');
      await mkdir(join(sourceDir, 'shared'), { recursive: true });
      await mkdir(join(sourceDir, 'plugins'), { recursive: true });
      await writeFile(join(sourceDir, 'shared', 'content.txt'), 'cached');
      await symlink('../shared', join(sourceDir, 'plugins', 'linked'));

      await addMarketplaceSourceFromSource({
        source: 'directory',
        path: sourceDir,
      });

      const cachedMarketplace = join(
        pluginHome,
        'marketplaces',
        'team-market',
      );
      expect(isAbsolute(await readlink(join(cachedMarketplace, 'plugins', 'linked')))).toBe(
        false,
      );

      await rm(sourceDir, { recursive: true, force: true });
      await expect(
        readFile(
          join(cachedMarketplace, 'plugins', 'linked', 'content.txt'),
          'utf-8',
        ),
      ).resolves.toBe('cached');
    },
  );

  // 【補足】別の取得元が同じ name を宣言した場合は、後から追加した取得元で上書きされる。
  it('allows a different source to overwrite the same marketplace name', async () => {
    await useTempPluginHome();
    const firstSource = await mkdtemp(join(tmpdir(), 'test-marketplace-src-'));
    const secondSource = await mkdtemp(join(tmpdir(), 'test-marketplace-src-'));
    tmpDirs.push(firstSource, secondSource);
    await writeMarketplace(firstSource, 'team-market');
    await writeMarketplace(secondSource, 'team-market');

    await addMarketplaceSourceFromSource({
      source: 'directory',
      path: firstSource,
    });
    const result = await addMarketplaceSourceFromSource({
      source: 'directory',
      path: secondSource,
    });

    expect(result).toMatchObject({
      name: 'team-market',
      alreadyMaterialized: false,
      resolvedSource: { source: 'directory', path: secondSource },
    });
    expect(loadKnownMarketplacesConfig()['team-market']).toMatchObject({
      source: { source: 'directory', path: secondSource },
    });
  });

  // 【補足】古いバージョンは取得元の文字列（URL など）を登録キーにしていた。同じ取得元を再追加したとき、
  // 古いキーのエントリを見つけて、マニフェストの name をキーにしたエントリへ置き換える（正規化）ことを検証。
  it('normalizes legacy same-source marketplace keys to the manifest name', async () => {
    await useTempPluginHome();
    const sourceDir = await mkdtemp(join(tmpdir(), 'test-marketplace-src-'));
    tmpDirs.push(sourceDir);
    await writeMarketplace(sourceDir, 'team-market');

    await addMarketplaceSourceFromSource({
      source: 'directory',
      path: sourceDir,
    });
    const config = loadKnownMarketplacesConfig();
    const entry = config['team-market'];
    delete config['team-market'];
    config['https://example.com/legacy-market.git'] = entry;
    saveKnownMarketplacesConfig(config);
    clearMarketplacesCache();

    const result = await addMarketplaceSourceFromSource({
      source: 'directory',
      path: sourceDir,
    });

    expect(result).toMatchObject({
      name: 'team-market',
      alreadyMaterialized: true,
    });
    const normalized = loadKnownMarketplacesConfig();
    expect(normalized['team-market']).toMatchObject({
      source: { source: 'directory', path: sourceDir },
    });
    expect(normalized['https://example.com/legacy-market.git']).toBeUndefined();
  });

  // 【補足】取得元オブジェクトの同一性判定は、プロパティの並び順に依存しないこと（JSON 文字列の単純比較ではダメ）。
  it('matches same-source entries regardless of object key order', async () => {
    await useTempPluginHome();
    const sourceDir = await mkdtemp(join(tmpdir(), 'test-marketplace-src-'));
    tmpDirs.push(sourceDir);
    await writeMarketplace(sourceDir, 'team-market');
    saveKnownMarketplacesConfig({
      legacy: {
        source: {
          source: 'github',
          path: '.claude-plugin/marketplace.json',
          ref: 'main',
          repo: 'acme/plugins',
        },
        installLocation: sourceDir,
        lastUpdated: new Date().toISOString(),
      },
    });

    const result = await addMarketplaceSourceFromSource({
      source: 'github',
      repo: 'acme/plugins',
      ref: 'main',
      path: '.claude-plugin/marketplace.json',
    });

    expect(result.alreadyMaterialized).toBe(true);
    expect(result.name).toBe('team-market');
  });

  // 【補足】ネストしたオブジェクト（HTTP ヘッダー headers）の中のキー順も無視して比較されること。
  it('matches nested source fields regardless of object key order', async () => {
    await useTempPluginHome();
    const sourceDir = await mkdtemp(join(tmpdir(), 'test-marketplace-src-'));
    tmpDirs.push(sourceDir);
    await writeMarketplace(sourceDir, 'team-market');
    saveKnownMarketplacesConfig({
      legacy: {
        source: {
          source: 'url',
          headers: {
            'X-Beta': '2',
            'X-Alpha': '1',
          },
          url: 'https://example.com/marketplace.json',
        },
        installLocation: sourceDir,
        lastUpdated: new Date().toISOString(),
      },
    });

    const result = await addMarketplaceSourceFromSource({
      source: 'url',
      url: 'https://example.com/marketplace.json',
      headers: {
        'X-Alpha': '1',
        'X-Beta': '2',
      },
    });

    expect(result.alreadyMaterialized).toBe(true);
    expect(result.name).toBe('team-market');
  });

  // 【補足】マーケットプレイスを削除すると:
  // 1. 登録一覧から消え、展開先ディレクトリ（marketplaces/team-market）も削除される。
  // 2. そこからインストールしたプラグイン（alpha@team-market）の記録が消え、他（local-plugin@local）は残る。
  // 3. プラグインのキャッシュディレクトリは即削除せず「孤児（orphaned）」として .orphaned_at マーカーを置く
  //    （実行中のセッションが使っている可能性があるため、後で掃除する）。
  it('removes installed plugins from a deleted marketplace', async () => {
    const pluginHome = await useTempPluginHome();
    const sourceDir = await mkdtemp(join(tmpdir(), 'test-marketplace-src-'));
    tmpDirs.push(sourceDir);
    await writeMarketplace(sourceDir, 'team-market');
    await addMarketplaceSourceFromSource({
      source: 'directory',
      path: sourceDir,
    });

    const alphaInstallPath = join(
      pluginHome,
      'cache',
      'team-market',
      'alpha',
      '1.0.0',
    );
    await mkdir(alphaInstallPath, { recursive: true });
    addPluginInstallation('alpha@team-market', {
      scope: 'user',
      installPath: alphaInstallPath,
    });
    addPluginInstallation('local-plugin@local', {
      scope: 'user',
      installPath: join(pluginHome, 'cache', 'local', 'local-plugin', 'local'),
    });

    const result = await removeMarketplaceSource('team-market');

    expect(loadKnownMarketplacesConfig()['team-market']).toBeUndefined();
    expect(result.removedPluginIds).toEqual(['alpha@team-market']);
    expect(result.orphanedPaths).toEqual([alphaInstallPath]);
    expect(
      loadInstalledPluginsFromDisk().plugins['alpha@team-market'],
    ).toBeUndefined();
    expect(
      loadInstalledPluginsFromDisk().plugins['local-plugin@local'],
    ).toHaveLength(1);
    expect(
      existsSync(join(pluginHome, 'marketplaces', 'team-market')),
    ).toBe(false);
    expect(existsSync(join(alphaInstallPath, '.orphaned_at'))).toBe(true);
  });

  // 【補足】安全策: installLocation がマーケットプレイス用キャッシュ外（ここでは利用者の取得元ディレクトリそのもの）を
  // 指していたら、再帰削除をしない（skippedCacheRemoval: true）。誤ってユーザーのファイルを消さないため。
  it('does not recursively remove install locations outside marketplace cache', async () => {
    await useTempPluginHome();
    const sourceDir = await mkdtemp(join(tmpdir(), 'test-marketplace-src-'));
    tmpDirs.push(sourceDir);
    await writeMarketplace(sourceDir, 'team-market');
    saveKnownMarketplacesConfig({
      'team-market': {
        source: { source: 'directory', path: sourceDir },
        installLocation: sourceDir,
        lastUpdated: new Date().toISOString(),
      },
    });

    const result = await removeMarketplaceSource('team-market');

    expect(result.skippedCacheRemoval).toBe(true);
    expect(existsSync(sourceDir)).toBe(true);
    expect(loadKnownMarketplacesConfig()['team-market']).toBeUndefined();
  });

  // 【補足】追加時に、カタログ内の相対パスのプラグイン取得元が、キャッシュ内の絶対パスに変換されること。
  // `lookup!` の `!` は非 null アサーション（null でないと開発者が保証する TypeScript の記法）。
  it('normalizes relative plugin sources to absolute paths on add', async () => {
    const pluginHome = await useTempPluginHome();
    const sourceDir = await mkdtemp(join(tmpdir(), 'test-marketplace-src-'));
    tmpDirs.push(sourceDir);
    await writeMarketplaceWithRelativePlugin(sourceDir, 'team-market', 'alpha');

    await addMarketplaceSourceFromSource({
      source: 'directory',
      path: sourceDir,
    });

    const lookup = await getPluginById('alpha@team-market');
    expect(lookup).not.toBeNull();
    const source = lookup!.entry.source;
    expect(typeof source).toBe('string');
    expect(isAbsolute(source as string)).toBe(true);
    expect(source).not.toContain('./');
    expect(source).toBe(
      join(pluginHome, 'marketplaces', 'team-market', 'plugins', 'alpha'),
    );
    // The normalized source must point at a real directory on disk.
    // 正規化後の取得元は、ディスク上に実在するディレクトリを指していなければならない。
    expect(existsSync(source as string)).toBe(true);
  });

  // 【補足】メモリキャッシュを捨ててディスクから読み直した場合も、取得元は絶対パスで返されること。
  it('exposes absolute plugin sources when loading a marketplace from disk', async () => {
    const pluginHome = await useTempPluginHome();
    const sourceDir = await mkdtemp(join(tmpdir(), 'test-marketplace-src-'));
    tmpDirs.push(sourceDir);
    await writeMarketplaceWithRelativePlugin(sourceDir, 'team-market', 'alpha');

    await addMarketplaceSourceFromSource({
      source: 'directory',
      path: sourceDir,
    });
    // Drop the in-memory cache so the next read comes from disk.
    // メモリキャッシュを捨てて、次の読み込みがディスクから行われるようにする。
    clearMarketplacesCache();

    const marketplace = await getMarketplace('team-market');
    expect(marketplace).not.toBeNull();
    const entry = marketplace!.plugins.find((p) => p.name === 'alpha');
    expect(entry).toBeDefined();
    expect(isAbsolute(entry!.source as string)).toBe(true);
    expect(entry!.source).toBe(
      join(pluginHome, 'marketplaces', 'team-market', 'plugins', 'alpha'),
    );
  });

  // 【補足】refresh（取得元からの再取得）後も、相対パスが再び絶対パスに正規化されること。
  it('re-normalizes relative plugin sources on refresh', async () => {
    const pluginHome = await useTempPluginHome();
    const sourceDir = await mkdtemp(join(tmpdir(), 'test-marketplace-src-'));
    tmpDirs.push(sourceDir);
    await writeMarketplaceWithRelativePlugin(sourceDir, 'team-market', 'alpha');

    await addMarketplaceSourceFromSource({
      source: 'directory',
      path: sourceDir,
    });
    clearMarketplacesCache();

    const marketplace = await refreshMarketplace('team-market');
    const entry = marketplace.plugins.find((p) => p.name === 'alpha');
    expect(entry).toBeDefined();
    expect(isAbsolute(entry!.source as string)).toBe(true);
    expect(entry!.source).toBe(
      join(pluginHome, 'marketplaces', 'team-market', 'plugins', 'alpha'),
    );
  });

  // 【補足】取得元が消えて refresh が失敗しても、以前のキャッシュ（version 1.0.0）が壊れずに残ること。
  // 先に古いキャッシュを消してから取得する実装だと、失敗時にカタログが失われてしまう。
  it('keeps the previous cache when a marketplace refresh fails', async () => {
    await useTempPluginHome();
    const sourceDir = await mkdtemp(
      join(tmpdir(), 'test-marketplace-refresh-src-'),
    );
    tmpDirs.push(sourceDir);
    await writeMarketplace(sourceDir, 'team-market', '1.0.0');
    await addMarketplaceSource('team-market', {
      source: 'directory',
      path: sourceDir,
    });
    await rm(sourceDir, { recursive: true, force: true });

    await expect(refreshMarketplace('team-market')).rejects.toThrow();

    clearMarketplacesCache();
    expect((await getMarketplace('team-market'))?.metadata?.version).toBe(
      '1.0.0',
    );
  });

  // 【補足】replaceMarketplaceSource() で取得元を差し替えると、新しい内容（2.0.0）が取り込まれ、
  // 登録一覧の source が新しい取得元になる。一方、利用者が設定した autoUpdate: false などは保持される。
  it('replaces a marketplace source and persists the declared source', async () => {
    const pluginHome = await useTempPluginHome();
    const oldSourceDir = await mkdtemp(
      join(tmpdir(), 'test-marketplace-old-src-'),
    );
    const newSourceDir = await mkdtemp(
      join(tmpdir(), 'test-marketplace-new-src-'),
    );
    tmpDirs.push(oldSourceDir, newSourceDir);
    await writeMarketplace(oldSourceDir, 'team-market', '1.0.0');
    await writeMarketplace(newSourceDir, 'team-market', '2.0.0');

    await addMarketplaceSource('team-market', {
      source: 'directory',
      path: oldSourceDir,
    });
    const config = loadKnownMarketplacesConfig();
    config['team-market']!.autoUpdate = false;
    saveKnownMarketplacesConfig(config);
    const replacementSource = {
      source: 'directory' as const,
      path: newSourceDir,
    };

    const marketplace = await replaceMarketplaceSource(
      'team-market',
      replacementSource,
    );

    expect(marketplace.metadata?.version).toBe('2.0.0');
    expect(loadKnownMarketplacesConfig()['team-market']).toMatchObject({
      source: replacementSource,
      installLocation: join(pluginHome, 'marketplaces', 'team-market'),
      autoUpdate: false,
    });
    clearMarketplacesCache();
    expect((await getMarketplace('team-market'))?.metadata?.version).toBe(
      '2.0.0',
    );
  });

  // 【補足】存在しない取得元への差し替えが失敗した場合は、登録情報もキャッシュも元のまま（ロールバック）。
  it('keeps the previous source and cache when source replacement fails', async () => {
    await useTempPluginHome();
    const oldSourceDir = await mkdtemp(
      join(tmpdir(), 'test-marketplace-old-src-'),
    );
    tmpDirs.push(oldSourceDir);
    await writeMarketplace(oldSourceDir, 'team-market', '1.0.0');
    const oldSource = {
      source: 'directory' as const,
      path: oldSourceDir,
    };
    await addMarketplaceSource('team-market', oldSource);

    await expect(
      replaceMarketplaceSource('team-market', {
        source: 'directory',
        path: join(oldSourceDir, 'missing'),
      }),
    ).rejects.toThrow();

    expect(loadKnownMarketplacesConfig()['team-market']?.source).toEqual(
      oldSource,
    );
    clearMarketplacesCache();
    expect((await getMarketplace('team-market'))?.metadata?.version).toBe(
      '1.0.0',
    );
  });
});

// 【補足】resolveSubPathManifestPath(root, subPath) のテスト。取得元のサブパス指定から、読むべき
// marketplace.json のパスを決める。規則の概要:
//   1. subPath が .json で終わる（大文字小文字無視）か、実在ファイルを指す → そのパスをそのまま使う。
//   2. ディレクトリなら規約に従って探す: 現在のブランド用ディレクトリ（.qwen-plugin）→ .claude-plugin の順。
//   3. どれも無ければ既定パス（.qwen-plugin/marketplace.json）を返し、読み込み時の ENOENT で分かりやすく失敗させる。
describe('resolveSubPathManifestPath', () => {
  async function makeTempDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'test-subpath-test-'));
    tmpDirs.push(dir);
    return dir;
  }

  // 【補足】.claude-plugin と .qwen-plugin の両方がある場合、探索でもキャッシュからの読み込みでも
  // .qwen-plugin（自社ブランド）が優先されること。ディレクトリ名に日本語/中国語と空白を含めて、パス処理の頑健性も確認。
  it('prefers Qwen marketplace metadata in discovery and disk cache loading', async () => {
    const root = await useTempPluginHome();
    const dir = join(root, '中文 marketplace');
    await writeMarketplace(dir, 'legacy-market');
    await mkdir(join(dir, '.qwen-plugin'));
    await writeFile(
      join(dir, '.qwen-plugin', 'marketplace.json'),
      JSON.stringify({
        name: 'qwen-market',
        owner: { name: 'Test Owner' },
        plugins: [],
      }),
    );

    expect(await resolveSubPathManifestPath(root, '中文 marketplace')).toBe(
      join(dir, '.qwen-plugin', 'marketplace.json'),
    );
    await addMarketplaceSourceFromSource({ source: 'directory', path: dir });
    clearMarketplacesCache();
    expect((await getMarketplace('qwen-market'))?.name).toBe('qwen-market');
  });

  // 【補足】規則 1: .json で終わるサブパスはそのまま採用。
  it('returns direct path when subPath ends in .json', async () => {
    const root = await makeTempDir();
    const claudeDir = join(root, '.claude-plugin');
    await mkdir(claudeDir, { recursive: true });
    await writeFile(join(claudeDir, 'marketplace.json'), '{}');

    const result = await resolveSubPathManifestPath(
      root,
      '.claude-plugin/marketplace.json',
    );
    expect(result).toBe(join(root, '.claude-plugin', 'marketplace.json'));
  });

  // 【補足】拡張子判定は大文字小文字を区別しない（ファイルが無くてもそのパスを返す）。
  it('handles case-insensitive .JSON suffix', async () => {
    const root = await makeTempDir();

    const result = await resolveSubPathManifestPath(
      root,
      'Plugin/MARKETPLACE.JSON',
    );
    expect(result).toBe(join(root, 'Plugin', 'MARKETPLACE.JSON'));
  });

  // 【補足】拡張子がなくても、実在するファイルならそのパスを採用する。
  it('returns direct path when subPath resolves to an existing file', async () => {
    const root = await makeTempDir();
    const customFile = join(root, 'custom-manifest');
    await writeFile(customFile, '{}');

    const result = await resolveSubPathManifestPath(root, 'custom-manifest');
    expect(result).toBe(customFile);
  });

  // 【補足】規則 2: ディレクトリ指定なら、その中の規約上の場所（ここでは .claude-plugin）を探す。
  it('falls back to convention discovery when subPath is a directory', async () => {
    const root = await makeTempDir();
    const subdir = join(root, 'subdir');
    const claudeDir = join(subdir, '.claude-plugin');
    await mkdir(claudeDir, { recursive: true });
    await writeFile(join(claudeDir, 'marketplace.json'), '{}');

    const result = await resolveSubPathManifestPath(root, 'subdir');
    expect(result).toBe(join(subdir, '.claude-plugin', 'marketplace.json'));
  });

  // 【補足】両方ある場合は現在のブランド用ディレクトリ（BRAND_PLUGIN_META_DIR）が優先される。
  it('prefers the current brand over .claude-plugin in directory fallback', async () => {
    const root = await makeTempDir();
    const subdir = join(root, 'subdir');
    await mkdir(join(subdir, BRAND_PLUGIN_META_DIR), { recursive: true });
    await writeFile(join(subdir, BRAND_PLUGIN_META_DIR, 'marketplace.json'), '{}');
    await mkdir(join(subdir, '.claude-plugin'), { recursive: true });
    await writeFile(join(subdir, '.claude-plugin', 'marketplace.json'), '{}');

    const result = await resolveSubPathManifestPath(root, 'subdir');
    expect(result).toBe(join(subdir, BRAND_PLUGIN_META_DIR, 'marketplace.json'));
  });

  // 【補足】規則 3: 存在しないディレクトリでも例外にせず既定パスを返す（読み込み時に明確なエラーになる）。
  it('returns default path for nonexistent directory (clear error on read)', async () => {
    const root = await makeTempDir();

    const result = await resolveSubPathManifestPath(root, 'nonexistent');
    expect(result).toBe(
      join(root, 'nonexistent', '.qwen-plugin', 'marketplace.json'),
    );
  });

  // 【補足】CC（Claude Code）の標準レイアウトどおり path に ".claude-plugin" を指定した場合も正しく解決される。
  it('resolves the canonical CC layout when path is ".claude-plugin"', async () => {
    const root = await makeTempDir();
    const claudeDir = join(root, '.claude-plugin');
    await mkdir(claudeDir, { recursive: true });
    await writeFile(join(claudeDir, 'marketplace.json'), '{}');

    const result = await resolveSubPathManifestPath(root, '.claude-plugin');
    expect(result).toBe(join(root, '.claude-plugin', 'marketplace.json'));
  });

  // 【補足】明示した .json が存在しなくてもパスはそのまま返り、呼び出し側の readFile で ENOENT（ファイルなし）になる。
  it('returns a path that surfaces ENOENT cleanly when explicit .json file is missing', async () => {
    const root = await makeTempDir();

    const result = await resolveSubPathManifestPath(
      root,
      '.claude-plugin/marketplace.json',
    );
    expect(result).toBe(join(root, '.claude-plugin', 'marketplace.json'));
    // Verify the consumer-side readFile produces a meaningful ENOENT
    // 利用側の readFile が意味のある ENOENT エラーを出すことを確認する。
    await expect(readFile(result, 'utf-8')).rejects.toThrow(/ENOENT/);
  });
});
