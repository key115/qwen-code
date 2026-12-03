/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BRAND_PLUGIN_META_DIR,
  ENV_PLUGIN_CACHE_DIR,
  ENV_PLUGIN_ZIP_CACHE,
} from '../config/brand.js';
import { getMarketplaceJsonRelativePath } from './zipCache.js';
import { saveMarketplaceJsonToZipCache } from './zipCacheAdapters.js';

// 【補足】このファイルの役割: zipCacheAdapters.ts の saveMarketplaceJsonToZipCache() の単体テスト。
// この関数は、インストール済みマーケットプレイスの marketplace.json を「ZIP キャッシュ」
// （環境変数で有効化される、プラグイン一式をキャッシュするディレクトリ）に保存する。
// marketplace.json の候補は複数あり、ブランドのメタデータディレクトリ（既定 .qwen-plugin/）配下を
// ルート直下より優先して読む必要がある。その優先順位が正しいかを検証する。

const tmpDirs: string[] = [];

// 【補足】vi.stubEnv() で書き換えた環境変数を元に戻し、一時ディレクトリを削除する。
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const dir of tmpDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe('marketplace manifest zip cache', () => {
  // 【補足】手順:
  // 1. 環境変数で ZIP キャッシュを有効化し、キャッシュ先を一時ディレクトリに向ける。
  // 2. source/.qwen-plugin/marketplace.json に本物の内容、source/marketplace.json にダミー '{}' を置く。
  // 3. 保存後、キャッシュに書かれた内容が .qwen-plugin 側（本物）であることを確認する。
  // ルート直下を先に読んでしまう実装だと '{}' がキャッシュされ、このテストが失敗する。
  it('caches branded metadata before the root fallback', async () => {
    const root = await mkdtemp(join(tmpdir(), 'marketplace-zip-test-'));
    tmpDirs.push(root);
    const cache = join(root, 'cache');
    const source = join(root, 'source');
    vi.stubEnv(ENV_PLUGIN_ZIP_CACHE, '1');
    vi.stubEnv(ENV_PLUGIN_CACHE_DIR, cache);
    await mkdir(join(source, BRAND_PLUGIN_META_DIR), { recursive: true });
    const content = JSON.stringify({ name: 'test-market' });
    await writeFile(join(source, BRAND_PLUGIN_META_DIR, 'marketplace.json'), content);
    await writeFile(join(source, 'marketplace.json'), '{}');

    await saveMarketplaceJsonToZipCache('test-market', source);

    expect(
      await readFile(
        join(cache, getMarketplaceJsonRelativePath('test-market')),
        'utf-8',
      ),
    ).toBe(content);
  });
});
