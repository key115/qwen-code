/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import fs, { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ENV_PLUGIN_CACHE_DIR } from '../config/brand.js';
import {
  commitLegacyMarketplaceAliases,
  discoverLegacyMarketplaceAliases,
  migrateInstalledPluginIds,
} from './legacyPluginIdentityMigration.js';
import {
  clearMarketplacesCache,
  loadKnownMarketplacesConfig,
  saveKnownMarketplacesConfig,
} from './management/marketplaceManager.js';
import { invalidateInstalledPluginsCache } from './management/installedPluginsManager.js';
import { checkEnabledPlugins } from './pluginStartupCheck.js';
import { runLogger } from '../utils/runLogger.js';

// 【補足】このファイルの役割: legacyPluginIdentityMigration.ts の移行処理の結合テスト（実ファイルを使う）。
// 背景: 旧 CLI はマーケットプレイスの取得元文字列（例: 'thedotmack/claude-mem'）をそのままキーにしていたが、
// 現在はマニフェスト（marketplace.json）の name（例: 'thedotmack'）を正式キーとする。
// そのため 'claude-mem@thedotmack/claude-mem' というプラグイン ID を 'claude-mem@thedotmack' に書き換える必要がある。
// 移行は 3 段階（本番では management/migrateLegacyPluginIdentities.ts が順に呼ぶ）:
//   1. discoverLegacyMarketplaceAliases(): 旧キー → 正式名の対応表を見つける
//   2. migrateInstalledPluginIds(): installed_plugins_v2.json のプラグイン ID を書き換える
//   3. commitLegacyMarketplaceAliases(): known_marketplaces.json のキーを書き換える
// 各テストは一時ディレクトリをプラグインのホーム（ENV_PLUGIN_CACHE_DIR）にして、実際の JSON ファイルを読み書きする。

// 【補足】node:fs のうち readFileSync だけを「本物を呼ぶスパイ」に差し替える（部分モック）。
// importOriginal で本物のモジュールを取得し、スプレッドで他の関数は本物のまま残す。
// こうすると特定のテストでだけ「状態ファイルの読み込み失敗」を注入できる。

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    readFileSync: vi.fn(actual.readFileSync),
  };
});

const LEGACY_MARKETPLACE = 'thedotmack/claude-mem';
const CANONICAL_MARKETPLACE = 'thedotmack';
const LEGACY_PLUGIN_ID = `claude-mem@${LEGACY_MARKETPLACE}`;
const CANONICAL_PLUGIN_ID = `claude-mem@${CANONICAL_MARKETPLACE}`;

// 【補足】各テスト用の一時プラグインホーム。beforeEach で作り afterEach で削除する。
let pluginHome: string;

// 【補足】毎回: readFileSync を本物の動作に戻し、一時ディレクトリを作って環境変数で指し示し、
// モジュール内のキャッシュ（マーケットプレイス一覧・インストール済み一覧）を消して前のテストの影響を断つ。
beforeEach(async () => {
  vi.mocked(readFileSync).mockReset().mockImplementation(fs.readFileSync);
  pluginHome = await mkdtemp(join(tmpdir(), 'plugin-identity-migration-'));
  vi.stubEnv(ENV_PLUGIN_CACHE_DIR, pluginHome);
  clearMarketplacesCache();
  invalidateInstalledPluginsCache();
});

afterEach(async () => {
  vi.restoreAllMocks();
  clearMarketplacesCache();
  invalidateInstalledPluginsCache();
  vi.unstubAllEnvs();
  await rm(pluginHome, { recursive: true, force: true });
});

describe('legacy plugin identity migration', () => {
  // 【補足】テスト名（中国語）の訳: 「読み込み診断は読み込み失敗と解析失敗を区別し、元ファイルを書き換えない」。
  // installed_plugins_v2.json の読み込みに失敗させ、次を確認する:
  //   - 移行は { changed: false, success: false } で止まる（壊れた可能性のある状態を上書きしない）
  //   - 警告ログの errorCode が、読み込み例外なら 'UNKNOWN'、途中で切れた JSON なら 'JSON_INVALID' になる
  //   - 元ファイルの内容が変わっていない
  // retry=true の場合は、1 回目を ENOENT（まだファイルが無い）にして再試行経路を通し、3 回目の読み込みで失敗させる。
  // it.each にオブジェクト配列を渡すと、テスト名の $retry などに各値が埋め込まれる。
  it.each([
    { retry: false, parseFailure: false, errorCode: 'UNKNOWN' },
    { retry: false, parseFailure: true, errorCode: 'JSON_INVALID' },
    { retry: true, parseFailure: false, errorCode: 'UNKNOWN' },
    { retry: true, parseFailure: true, errorCode: 'JSON_INVALID' },
  ])(
    '读取诊断区分读取和解析失败且不改写原文件（retry=$retry, parseFailure=$parseFailure）',
    async ({ retry, parseFailure, errorCode }) => {
      await writeInstalledState({
        [LEGACY_PLUGIN_ID]: [{ scope: 'user', installPath: '/fixture/plugin' }],
      });
      const before = await readFile(installedPath(), 'utf-8');
      const truncated = '{"version":2,"plugins":';
      const warn = vi.spyOn(runLogger, 'warn').mockImplementation(() => {});
      let stateReads = 0;
      vi.mocked(readFileSync).mockImplementation((...args) => {
        if (args[0] === installedPath()) {
          stateReads++;
          if (retry && stateReads === 1) {
            // 模拟首次读取时文件尚未生成，随后加载器能读取到文件。
            // （中国語の訳: 初回の読み込み時にはファイルがまだ生成されておらず、その後ローダーが読めるようになる状況を模擬する。）
            throw Object.assign(new Error('fixture missing'), {
              code: 'ENOENT',
            });
          }
          if (!retry || stateReads === 3) {
            if (parseFailure) return truncated;
            throw new Error('fixture read failure');
          }
        }
        return fs.readFileSync(...args);
      });

      expect(
        migrateInstalledPluginIds({
          [LEGACY_MARKETPLACE]: CANONICAL_MARKETPLACE,
        }),
      ).toEqual({ changed: false, success: false });
      expect(warn).toHaveBeenCalledWith(
        '[InstalledPlugins] State read failed',
        expect.objectContaining({
          errorCode,
          byteLength: Buffer.byteLength(before),
          mtimeMs: expect.any(Number),
          readByteLength: parseFailure
            ? Buffer.byteLength(truncated)
            : undefined,
          empty: parseFailure ? false : undefined,
        }),
      );
      expect(await readFile(installedPath(), 'utf-8')).toBe(before);
    },
  );

  // 【補足】正常系: 3 段階すべてを実行し、
  //   - 旧 ID のエントリが正式 ID に移る
  //   - 無関係なプラグイン（normal@market）や形式不正なキー（'malformed id'）は手を付けずに残る
  //   - known_marketplaces のキーも正式名に変わり、checkEnabledPlugins が「未インストール」と報告しなくなる
  // ことを確認する。
  it('discovers the manifest name and migrates installed and known state', async () => {
    const installLocation = await seedLegacyMarketplace();
    await writeInstalledState({
      [LEGACY_PLUGIN_ID]: [
        {
          scope: 'user',
          installPath: '/cache/legacy',
          version: '1.0.0',
        },
      ],
      'normal@market': [
        {
          scope: 'user',
          installPath: '/cache/normal',
          version: '2.0.0',
        },
      ],
      'malformed id': { siblingOwned: true },
    });

    const aliases = await discoverLegacyMarketplaceAliases();
    expect(aliases).toEqual({
      [LEGACY_MARKETPLACE]: CANONICAL_MARKETPLACE,
    });

    expect(migrateInstalledPluginIds(aliases)).toEqual({
      changed: true,
      success: true,
    });
    expect(commitLegacyMarketplaceAliases(aliases)).toEqual({
      changed: true,
      success: true,
    });

    const installed = await readInstalledState();
    expect(installed.plugins[LEGACY_PLUGIN_ID]).toBeUndefined();
    expect(installed.plugins[CANONICAL_PLUGIN_ID]).toEqual([
      {
        scope: 'user',
        installPath: '/cache/legacy',
        version: '1.0.0',
      },
    ]);
    expect(installed.plugins['normal@market']).toBeDefined();
    expect(installed.plugins['malformed id']).toEqual({
      siblingOwned: true,
    });

    const known = loadKnownMarketplacesConfig();
    expect(known[LEGACY_MARKETPLACE]).toBeUndefined();
    expect(known[CANONICAL_MARKETPLACE]?.installLocation).toBe(
      installLocation,
    );
    await expect(
      checkEnabledPlugins([CANONICAL_PLUGIN_ID]),
    ).resolves.toEqual([]);

    // Once committed, the repair is idempotent and no alias is rediscovered.
    // 一度確定（commit）すれば修復は冪等で、対応表が再び見つかることはない。
    expect(await discoverLegacyMarketplaceAliases()).toEqual({});
  });

  // 【補足】マーケットプレイスのキャッシュ（マニフェスト）が無いと正式名が分からないので、対応表は空になり、
  // インストール記録も known_marketplaces も一切変更しないこと（推測で書き換えない）。
  it('keeps legacy state untouched when the cached manifest is unavailable', async () => {
    saveKnownMarketplacesConfig({
      [LEGACY_MARKETPLACE]: {
        source: { source: 'github', repo: LEGACY_MARKETPLACE },
        installLocation: join(pluginHome, 'missing-marketplace-cache'),
        lastUpdated: '2026-01-01T00:00:00.000Z',
      },
    });
    await writeInstalledState({
      [LEGACY_PLUGIN_ID]: [
        { scope: 'user', installPath: '/cache/legacy', version: '1.0.0' },
      ],
    });
    const before = await readFile(installedPath(), 'utf-8');

    expect(await discoverLegacyMarketplaceAliases()).toEqual({});
    expect(await readFile(installedPath(), 'utf-8')).toBe(before);
    expect(loadKnownMarketplacesConfig()[LEGACY_MARKETPLACE]).toBeDefined();
  });

  // 【補足】旧 ID と正式 ID の両方にインストール記録がある場合はマージする。同じスコープ（user）で衝突したら
  // 正式 ID 側（新しい 2.0.0）を優先し、旧 ID にしか無いスコープ（project）は追加されること。
  it('merges into an existing canonical install with canonical entries winning', async () => {
    await seedLegacyMarketplace();
    await writeInstalledState({
      [LEGACY_PLUGIN_ID]: [
        {
          scope: 'user',
          installPath: '/cache/legacy',
          version: '1.0.0',
        },
        {
          scope: 'project',
          projectPath: '/project',
          installPath: '/cache/legacy-project',
          version: '1.0.0',
        },
      ],
      [CANONICAL_PLUGIN_ID]: [
        {
          scope: 'user',
          installPath: '/cache/canonical',
          version: '2.0.0',
        },
      ],
    });

    const aliases = await discoverLegacyMarketplaceAliases();
    expect(migrateInstalledPluginIds(aliases).success).toBe(true);

    const installed = await readInstalledState();
    expect(installed.plugins[CANONICAL_PLUGIN_ID]).toEqual([
      {
        scope: 'user',
        installPath: '/cache/canonical',
        version: '2.0.0',
      },
      {
        scope: 'project',
        projectPath: '/project',
        installPath: '/cache/legacy-project',
        version: '1.0.0',
      },
    ]);
  });
});

// 【補足】以下はテスト用ヘルパー。
// seedLegacyMarketplace(): 旧形式のキー（'thedotmack/claude-mem'）で登録されたマーケットプレイスと、
// 正式名 'thedotmack' を持つマニフェスト（.claude-plugin/marketplace.json）を一時ディレクトリに作る。
async function seedLegacyMarketplace(): Promise<string> {
  const installLocation = join(
    pluginHome,
    'marketplaces',
    'thedotmack',
    'claude-mem',
  );
  const manifestDir = join(installLocation, '.claude-plugin');
  await mkdir(manifestDir, { recursive: true });
  await writeFile(
    join(manifestDir, 'marketplace.json'),
    JSON.stringify({
      name: CANONICAL_MARKETPLACE,
      owner: { name: 'The Dot Mack' },
      plugins: [{ name: 'claude-mem', source: './plugin' }],
    }),
  );
  await mkdir(join(installLocation, 'plugin'), { recursive: true });
  saveKnownMarketplacesConfig({
    [LEGACY_MARKETPLACE]: {
      source: { source: 'github', repo: LEGACY_MARKETPLACE },
      installLocation,
      lastUpdated: '2026-01-01T00:00:00.000Z',
    },
  });
  clearMarketplacesCache();
  return installLocation;
}

// 【補足】installedPath() / writeInstalledState() / readInstalledState(): インストール記録ファイル
// （installed_plugins_v2.json）のパス取得・書き込み・読み込み。
function installedPath(): string {
  return join(pluginHome, 'installed_plugins_v2.json');
}

async function writeInstalledState(
  plugins: Record<string, unknown>,
): Promise<void> {
  await writeFile(installedPath(), JSON.stringify({ version: 2, plugins }));
}

async function readInstalledState(): Promise<{
  version: number;
  plugins: Record<string, unknown>;
}> {
  return JSON.parse(await readFile(installedPath(), 'utf-8')) as {
    version: number;
    plugins: Record<string, unknown>;
  };
}
