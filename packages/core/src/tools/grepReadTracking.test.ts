/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: grepReadTracking.ts の recordGrepResultFileReads() の単体テスト。
// この関数は grep.ts / ripGrep.ts（Grep 系ツール）の execute() から呼ばれ、検索結果に出たファイルを
// FileReadCache（services/fileReadCache.ts）に「部分的に読んだ（lastReadWasFull=false）」として記録する。
// これにより、grep で中身を見たファイルを後続の編集ツールが「未読」扱いしにくくなる。
// テストでは本物の一時ファイルと本物の FileReadCache を使い、キャッシュ状態（unknown / fresh）で結果を確認する。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Config } from '../config/config.js';
import { FileReadCache } from '../services/fileReadCache.js';
import { recordGrepResultFileReads } from './grepReadTracking.js';

describe('recordGrepResultFileReads', () => {
  let tempRootDir: string;
  let fileReadCache: FileReadCache;

  beforeEach(async () => {
    tempRootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'grep-read-cache-'));
    fileReadCache = new FileReadCache();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(tempRootDir, { recursive: true, force: true });
  });

  // 【補足】Config のうちキャッシュ関連の 2 メソッドだけを持つ最小モックを作る。
  // 引数の既定値（`= fileReadCache`）は TypeScript/JavaScript のデフォルト引数（Java には無い構文）。
  function mockConfig(
    cache: FileReadCache | undefined = fileReadCache,
    disabled = false,
  ): Config {
    return {
      getFileReadCacheDisabled: () => disabled,
      getFileReadCache: () => cache,
    } as unknown as Config;
  }

  // 【補足】設定でキャッシュが無効なら何も記録しない（state が 'unknown' のまま）。
  it('does nothing when the cache is disabled', async () => {
    const filePath = path.join(tempRootDir, 'result.ts');
    await fs.writeFile(filePath, 'match');
    const stats = await fs.stat(filePath);

    await recordGrepResultFileReads(mockConfig(fileReadCache, true), [
      filePath,
    ]);

    expect(fileReadCache.check(stats).state).toBe('unknown');
  });

  // 【補足】Config がキャッシュを持たない（undefined）場合も例外を投げず正常終了することを確認する。
  it('does nothing when the config has no cache', async () => {
    const filePath = path.join(tempRootDir, 'result.ts');
    await fs.writeFile(filePath, 'match');

    await expect(
      recordGrepResultFileReads(mockConfig(undefined), [filePath]),
    ).resolves.toBeUndefined();
  });

  // 【補足】通常のテキストファイルは「新鮮（fresh）・部分読み（lastReadWasFull=false）・キャッシュ可（lastReadCacheable=true）」として記録される。
  // `if (result.state === 'fresh')` は判別可能なユニオン型（discriminated union）の型絞り込みで、この中でだけ result.entry にアクセスできる。
  it('records text grep results as partial cacheable reads', async () => {
    const filePath = path.join(tempRootDir, 'result.ts');
    await fs.writeFile(filePath, 'const value = "match";');
    const stats = await fs.stat(filePath);

    await recordGrepResultFileReads(mockConfig(), [filePath]);

    const result = fileReadCache.check(stats);
    expect(result.state).toBe('fresh');
    if (result.state === 'fresh') {
      expect(result.entry.lastReadWasFull).toBe(false);
      expect(result.entry.lastReadCacheable).toBe(true);
    }
  });

  // 【補足】.ipynb（Jupyter ノートブック）は JSON 構造なので grep の断片では内容を代表できず、lastReadCacheable=false で記録される。
  it('does not make notebook grep results cacheable', async () => {
    const filePath = path.join(tempRootDir, 'notebook.ipynb');
    await fs.writeFile(filePath, '{"cells":[{"source":"match"}]}');
    const stats = await fs.stat(filePath);

    await recordGrepResultFileReads(mockConfig(), [filePath]);

    const result = fileReadCache.check(stats);
    expect(result.state).toBe('fresh');
    if (result.state === 'fresh') {
      expect(result.entry.lastReadWasFull).toBe(false);
      expect(result.entry.lastReadCacheable).toBe(false);
    }
  });

  // 【補足】ディレクトリなど通常ファイル以外のパスは記録しない。
  it('ignores non-file grep result paths', async () => {
    const dirPath = path.join(tempRootDir, 'nested');
    await fs.mkdir(dirPath);
    const stats = await fs.stat(dirPath);

    await recordGrepResultFileReads(mockConfig(), [dirPath]);

    expect(fileReadCache.check(stats).state).toBe('unknown');
  });

  // 【補足】grep 実行後に消えたファイル（stat が ENOENT になる）は無視し、例外にしない。
  it('ignores result paths that disappear before stat', async () => {
    await expect(
      recordGrepResultFileReads(mockConfig(), [
        path.join(tempRootDir, 'missing.ts'),
      ]),
    ).resolves.toBeUndefined();
  });

  // 【補足】あるファイルの stat が権限エラー（EACCES）で失敗しても、残りのファイルの記録は続行することを確認する。
  // vi.spyOn で fs.stat を差し替え、blockedPath のときだけ例外を投げ、それ以外は本物の stat に委ねる。
  it('continues after a stat failure', async () => {
    const filePath = path.join(tempRootDir, 'result.ts');
    const blockedPath = path.join(tempRootDir, 'blocked.ts');
    await fs.writeFile(filePath, 'match');
    const stats = await fs.stat(filePath);
    const actualStat = fs.stat.bind(fs);
    vi.spyOn(fs, 'stat').mockImplementation(async (target) => {
      if (target === blockedPath) {
        throw Object.assign(new Error('denied'), { code: 'EACCES' });
      }
      return actualStat(target);
    });

    await recordGrepResultFileReads(mockConfig(), [blockedPath, filePath]);

    expect(fileReadCache.check(stats).state).toBe('fresh');
  });
});
