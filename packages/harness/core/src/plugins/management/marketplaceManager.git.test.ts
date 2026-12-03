/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: marketplaceManager.ts の addMarketplaceSource() のうち、GitHub 取得元
// （source: 'github'）から git clone する部分のテスト。まず SSH（git@github.com:...）で clone を試し、
// 非対話の SSH が失敗したら HTTPS（https://github.com/...）にフォールバックする挙動を検証する。
// 実際の git コマンドは実行せず、execPluginGit をモックして「clone 先に marketplace.json を書く」ことで
// clone 成功を擬似的に再現している。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ENV_PLUGIN_CACHE_DIR } from '../../config/brand.js';

// 【補足】vi.hoisted() は vi.mock() より先に評価される変数を作る仕組み。vi.mock() はファイル先頭へ
// 巻き上げ（hoist）られて import より前に実行されるため、通常の const をモックファクトリ内で参照できない。
const execPluginGitMock = vi.hoisted(() => vi.fn());

// 【補足】pluginGit.js の本物の実装を読み込んだうえで、execPluginGit だけをモックに差し替える（部分モック）。

vi.mock('../pluginGit.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../pluginGit.js')>()),
  execPluginGit: execPluginGitMock,
}));

import {
  addMarketplaceSource,
  clearMarketplacesCache,
} from './marketplaceManager.js';

const tmpDirs: string[] = [];

// 【補足】vi.stubEnv で差し替えた環境変数を戻し、モックの呼び出し履歴・実装をリセットし、
// マーケットプレイスのメモリキャッシュも消す（テスト間で状態が漏れないように）。
afterEach(async () => {
  vi.unstubAllEnvs();
  execPluginGitMock.mockReset();
  clearMarketplacesCache();
  for (const dir of tmpDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe('GitHub marketplace fetching', () => {
  // 【補足】SSH での clone が成功すれば HTTPS は試さない（git 呼び出しは 1 回のみ）ことを検証。
  // プライベートリポジトリは SSH 鍵認証でしか取れないことが多いため、SSH を優先する。
  it('keeps using SSH when the configured SSH path succeeds', async () => {
    const pluginHome = await mkdtemp(join(tmpdir(), 'test-github-market-'));
    tmpDirs.push(pluginHome);
    vi.stubEnv(ENV_PLUGIN_CACHE_DIR, pluginHome);
    clearMarketplacesCache();

    // 【補足】git clone の引数の最後（args.at(-1)）が clone 先ディレクトリ。そこにマーケットプレイスの
    // マニフェスト .claude-plugin/marketplace.json を書いて、clone が成功した状態を作る。
    execPluginGitMock.mockImplementationOnce(async (args: string[]) => {
      const targetDir = args.at(-1);
      if (!targetDir) throw new Error('missing clone target');
      const manifestDir = join(targetDir, '.claude-plugin');
      await mkdir(manifestDir, { recursive: true });
      await writeFile(
        join(manifestDir, 'marketplace.json'),
        JSON.stringify({
          name: 'ssh-market',
          owner: { name: 'Test' },
          plugins: [],
        }),
      );
    });

    await expect(
      addMarketplaceSource('ssh-market', {
        source: 'github',
        repo: 'owner/private-repo',
      }),
    ).resolves.toMatchObject({ name: 'ssh-market' });

    expect(execPluginGitMock).toHaveBeenCalledTimes(1);
    expect(execPluginGitMock.mock.calls[0]?.[0]).toEqual(
      expect.arrayContaining(['git@github.com:owner/private-repo.git']),
    );
  });

  // 【補足】1 回目（SSH）を 'Host key verification failed' で失敗させ、2 回目（HTTPS）で成功させる。
  // SSH 鍵や known_hosts が未設定の環境でも公開リポジトリを取得できるようにするフォールバックの検証。
  // mockRejectedValueOnce / mockImplementationOnce は呼び出し順に 1 回ずつ消費される。
  it('falls back from SSH to HTTPS when non-interactive SSH fails', async () => {
    const pluginHome = await mkdtemp(join(tmpdir(), 'test-github-market-'));
    tmpDirs.push(pluginHome);
    vi.stubEnv(ENV_PLUGIN_CACHE_DIR, pluginHome);
    clearMarketplacesCache();

    execPluginGitMock
      .mockRejectedValueOnce(new Error('Host key verification failed'))
      .mockImplementationOnce(async (args: string[]) => {
        const targetDir = args.at(-1);
        if (!targetDir) throw new Error('missing clone target');
        const manifestDir = join(targetDir, '.claude-plugin');
        await mkdir(manifestDir, { recursive: true });
        await writeFile(
          join(manifestDir, 'marketplace.json'),
          JSON.stringify({
            name: 'test-market',
            owner: { name: 'Test' },
            plugins: [],
          }),
        );
      });

    await expect(
      addMarketplaceSource('test-market', {
        source: 'github',
        repo: 'owner/repo',
      }),
    ).resolves.toMatchObject({ name: 'test-market' });

    expect(execPluginGitMock).toHaveBeenCalledTimes(2);
    expect(execPluginGitMock.mock.calls[0]?.[0]).toEqual(
      expect.arrayContaining(['git@github.com:owner/repo.git']),
    );
    expect(execPluginGitMock.mock.calls[1]?.[0]).toEqual(
      expect.arrayContaining(['https://github.com/owner/repo.git']),
    );
  });
});
