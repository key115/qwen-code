/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: pluginInstallationHelpers.ts の cacheAndRegisterPlugin()（取得したプラグインを
// バージョン付きキャッシュ <ホーム>/cache/<マーケットプレイス>/<名前>/<バージョン>/ へ配置し、
// インストール台帳に登録する処理）のテスト。主な観点:
//   1. シンボリックリンクの無害化（sanitize）: プラグイン外を指すリンクを持ち込まない。
//   2. スコープごとの projectPath の記録有無。
//   3. 既存キャッシュの置き換えが途中で失敗しても、古いキャッシュが残る（退避 → 配置 → ロールバック）。
// 実ファイルを一時ディレクトリに作って動かし、mkdir / rename だけは呼び出し検査や失敗注入のためにラップしている。
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  readdir,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';

import { ENV_PLUGIN_CACHE_DIR } from '../../config/brand.js';
import {
  getPluginInstallations,
  invalidateInstalledPluginsCache,
} from './installedPluginsManager.js';
import { getVersionedCachePath } from '../pluginDirectories.js';
import { cacheAndRegisterPlugin } from './pluginInstallationHelpers.js';
// 【補足】node:fs/promises を部分モック化。mkdir と rename を「本物を呼ぶ vi.fn」で包み、
// 呼び出し引数の検査（mkdir）や、特定条件での失敗注入（rename）をできるようにしている。
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, mkdir: vi.fn(actual.mkdir), rename: vi.fn(actual.rename) };
});

const tempDirs: string[] = [];

async function createTempDir(label: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), `plugin-install-${label}-`));
  tempDirs.push(dir);
  return dir;
}

// 【補足】mockClear は呼び出し履歴だけを消す。mockReset はテスト内で mockImplementation した失敗注入も
// 取り消し、vi.fn(actual.rename) に渡した元の実装（本物の rename）に戻す（vitest 3 の挙動）。
afterEach(async () => {
  vi.mocked(mkdir).mockClear();
  vi.mocked(rename).mockReset();
  vi.unstubAllEnvs();
  invalidateInstalledPluginsCache();
  await Promise.all(
    tempDirs.splice(0).map((dir) =>
      rm(dir, { recursive: true, force: true }),
    ),
  );
});

describe.skipIf(process.platform === 'win32')('cacheAndRegisterPlugin', () => {
  // 【補足】プラグイン内に 3 種類のシンボリックリンクを作り、キャッシュへコピーした結果を検証する:
  //   1. skills/internal → プラグイン内部（../shared/internal）: 相対リンクのまま保持。
  //   2. skills/marketplace-shared → マーケットプレイス内の共有ディレクトリ: リンクではなく実体の
  //      ディレクトリとしてコピーされる（キャッシュがマーケットプレイスに依存しなくなる）。
  //   3. skills/external → マーケットプレイス外の絶対パス: 持ち込まない（ENOENT）。任意の場所の
  //      ファイルをプラグインに取り込ませる攻撃を防ぐセキュリティ対策。
  // 最後にマーケットプレイスを削除しても、キャッシュから 1・2 の内容が読めることを確認する。
  // また作業用一時ディレクトリが OS の tmpdir 配下に「<ブランド名>-plugin-cache-」の名前で作られることも確認。
  it('sanitizes marketplace-backed plugin symlinks before version caching', async () => {
    const pluginHome = await createTempDir('home');
    const marketplaceRoot = await createTempDir('marketplace');
    const externalRoot = await createTempDir('external');
    vi.stubEnv(ENV_PLUGIN_CACHE_DIR, pluginHome);
    invalidateInstalledPluginsCache();

    const pluginRoot = join(marketplaceRoot, 'plugins', 'demo');
    const internalTarget = join(pluginRoot, 'shared', 'internal');
    const marketplaceSharedTarget = join(
      marketplaceRoot,
      'shared',
      'marketplace',
    );
    await mkdir(join(pluginRoot, '.claude-plugin'), { recursive: true });
    await mkdir(join(pluginRoot, 'skills'), { recursive: true });
    await mkdir(internalTarget, { recursive: true });
    await mkdir(marketplaceSharedTarget, { recursive: true });
    await writeFile(
      join(pluginRoot, '.claude-plugin', 'plugin.json'),
      JSON.stringify({ name: 'demo', version: '1.0.0' }),
    );
    await writeFile(join(internalTarget, 'content.txt'), 'internal');
    await writeFile(join(marketplaceSharedTarget, 'content.txt'), 'shared');
    await writeFile(join(externalRoot, 'content.txt'), 'external');
    await symlink('../shared/internal', join(pluginRoot, 'skills', 'internal'));
    await symlink(
      '../../../shared/marketplace',
      join(pluginRoot, 'skills', 'marketplace-shared'),
    );
    await symlink(externalRoot, join(pluginRoot, 'skills', 'external'));

    const result = await cacheAndRegisterPlugin(
      'demo@team-market',
      pluginRoot,
      'user',
      {
        marketplaceInstallLocation: marketplaceRoot,
        version: '1.0.0',
      },
    );

    expect(result.ok).toBe(true);
    const slug = process.env['BRAND_TEMP_PATH_SLUG'] || 'qwen-code';
    expect(mkdir).toHaveBeenCalledWith(
      expect.stringContaining(join(tmpdir(), `${slug}-plugin-cache-`)),
      { recursive: true },
    );
    if (!result.ok) return;
    const cachedSkills = join(result.installPath, 'skills');
    expect(isAbsolute(await readlink(join(cachedSkills, 'internal')))).toBe(
      false,
    );
    expect(
      (await lstat(join(cachedSkills, 'marketplace-shared'))).isDirectory(),
    ).toBe(true);
    await expect(lstat(join(cachedSkills, 'external'))).rejects.toMatchObject({
      code: 'ENOENT',
    });

    await rm(marketplaceRoot, { recursive: true, force: true });
    await expect(
      readFile(join(cachedSkills, 'internal', 'content.txt'), 'utf-8'),
    ).resolves.toBe('internal');
    await expect(
      readFile(
        join(cachedSkills, 'marketplace-shared', 'content.txt'),
        'utf-8',
      ),
    ).resolves.toBe('shared');
  });
});

describe.skipIf(process.platform === 'win32')(
  'cacheAndRegisterPlugin — projectPath scoping',
  () => {
    // 【補足】指定スコープで demo@team-market をインストールするヘルパー。
    // どちらのスコープでも projectPath: '/some/project' を渡し、記録されるかどうかを比較する。
    async function installAt(
      scope: 'user' | 'project',
      pluginId: string,
    ): Promise<void> {
      const pluginHome = await createTempDir('home');
      const marketplaceRoot = await createTempDir('marketplace');
      vi.stubEnv(ENV_PLUGIN_CACHE_DIR, pluginHome);
      invalidateInstalledPluginsCache();

      const pluginRoot = join(marketplaceRoot, 'plugins', 'demo');
      await mkdir(join(pluginRoot, '.claude-plugin'), { recursive: true });
      await writeFile(
        join(pluginRoot, '.claude-plugin', 'plugin.json'),
        JSON.stringify({ name: 'demo', version: '1.0.0' }),
      );

      const result = await cacheAndRegisterPlugin(pluginId, pluginRoot, scope, {
        marketplaceInstallLocation: marketplaceRoot,
        version: '1.0.0',
        projectPath: '/some/project',
      });
      expect(result.ok).toBe(true);
    }

    // 【補足】user スコープはプロジェクトに依存しないので、projectPath を渡されても記録しない。
    it('omits projectPath on a user-scope install', async () => {
      await installAt('user', 'demo@team-market');

      const [entry] = getPluginInstallations('demo@team-market');
      expect(entry.scope).toBe('user');
      expect(entry.projectPath).toBeUndefined();
    });

    // 【補足】project スコープは projectPath を記録する（どのプロジェクトで有効かの判定に使う）。
    it('records projectPath on a project-scope install', async () => {
      await installAt('project', 'demo@team-market');

      const [entry] = getPluginInstallations('demo@team-market');
      expect(entry.scope).toBe('project');
      expect(entry.projectPath).toBe('/some/project');
    });
  },
);

// 【補足】バージョン 'unknown'（版が決められないプラグイン）は再インストールのたびに同じキャッシュパスを
// 上書きするため、既存キャッシュの安全な置き換えが必要になる。rename に失敗を注入して 3 パターンを検証:
//   - success: 置き換え成功 → 新しい内容（new.txt）になり ok: true。
//   - backup : 既存キャッシュの退避（cache → .backup-*）で EPERM → 失敗し、古い内容（old.txt）が残る。
//   - publish: 一時コピー（.tmp-*）を本来のパスへ移す段階で EPERM → 退避を戻して古い内容が残る。
// どの場合も親ディレクトリには 'unknown' だけが残り、.tmp- や .backup- のゴミが残らないことを確認する。
// Object.assign(new Error(...), { code: 'EPERM' }) は Node のシステムエラーに似せた例外を作る書き方。
it.each(['success', 'backup', 'publish'] as const)(
  'replaces unknown cache safely: %s',
  async (failure) => {
    const pluginHome = await createTempDir('swap-home');
    const source = await createTempDir('swap-source');
    vi.stubEnv(ENV_PLUGIN_CACHE_DIR, pluginHome);
    invalidateInstalledPluginsCache();
    await mkdir(join(source, '.claude-plugin'));
    await writeFile(
      join(source, '.claude-plugin', 'plugin.json'),
      JSON.stringify({ name: 'demo' }),
    );
    await writeFile(join(source, 'new.txt'), 'new');
    const cache = getVersionedCachePath('team-market', 'demo', 'unknown');
    await mkdir(cache, { recursive: true });
    await writeFile(join(cache, 'old.txt'), 'keep');
    const actual =
      await vi.importActual<typeof import('node:fs/promises')>(
        'node:fs/promises',
      );
    vi.mocked(rename).mockImplementation(async (from, to) => {
      if (
        (failure === 'backup' && from === cache) ||
        (failure === 'publish' &&
          to === cache &&
          String(from).includes('.tmp-'))
      ) {
        throw Object.assign(new Error('directory busy'), { code: 'EPERM' });
      }
      return actual.rename(from, to);
    });
    const result = await cacheAndRegisterPlugin(
      'demo@team-market',
      source,
      'user',
      { version: 'unknown' },
    );
    expect(result.ok).toBe(failure === 'success');
    await expect(
      readFile(
        join(cache, failure === 'success' ? 'new.txt' : 'old.txt'),
        'utf8',
      ),
    ).resolves.toBe(failure === 'success' ? 'new' : 'keep');
    expect(await readdir(dirname(cache))).toEqual(['unknown']);
  },
);
