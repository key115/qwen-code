/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Regression coverage for the plugin install failure reported as
 * `Install failed: Failed to fetch plugin: undefined is not an object
 * (evaluating 'C.close().catch')`.
 *
 * The packaged CLI runs on the bun runtime, where `Dir.close()` does not return
 * a thenable once async iteration has already closed the handle. The old
 * `await handle.close().catch(() => {})` in `copyDirectory`'s `finally` block
 * therefore threw a `TypeError` out of an otherwise successful copy, which
 * bubbled up as a raw install failure.
 *
 * `node:fs/promises` lives in its own test file because the mock has to wrap
 * `opendir` for every case; the rest of the copier is covered against the real
 * filesystem in `pluginTreeCopy.test.ts`.
 *
 * 日本語
 * 次のエラーで報告されたプラグインのインストール失敗に対する回帰テスト:
 * `Install failed: Failed to fetch plugin: undefined is not an object
 * (evaluating 'C.close().catch')`
 *
 * パッケージ版の CLI は bun ランタイムで動く。bun では、非同期イテレーション（for await）が
 * すでにハンドルを閉じた後の `Dir.close()` が thenable（Promise のように then を持つ値）を返さない。
 * そのため `copyDirectory` の `finally` ブロックにあった旧コード
 * `await handle.close().catch(() => {})` が、成功しているはずのコピーから `TypeError` を投げ、
 * それがそのままインストール失敗として表に出ていた。
 *
 * `node:fs/promises` のモックは全ケースで `opendir` を包む必要があるため、このテストは
 * 独立したファイルにしている。コピー処理のそれ以外の部分は `pluginTreeCopy.test.ts` で
 * 実ファイルシステムを使って検証している。
 */

import type { Dir } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { copyPluginTree } from './pluginTreeCopy.js';

// 【補足】モックの意図: 本物の fs/promises をそのまま使いつつ、opendir() が返す Dir だけを
// 「close() が Promise を返さない」bun 風のオブジェクトに包み替える。Node.js 上で bun の挙動を再現するため。
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    opendir: (async (
      ...args: Parameters<typeof actual.opendir>
    ): Promise<Dir> => {
      const handle = await actual.opendir(...args);
      return withNonThenableClose(handle);
    }) as typeof actual.opendir,
  };
});

/** Mimics bun: `close()` still closes the handle but returns a plain value. */
// 日本語: bun の挙動をまねる。`close()` はハンドルを閉じるが、戻り値は Promise ではなく普通の値（undefined）。
function withNonThenableClose(handle: Dir): Dir {
  return {
    path: handle.path,
    [Symbol.asyncIterator]: () => handle[Symbol.asyncIterator](),
    read: () => handle.read(),
    close: () => {
      // Release the real handle without exposing a promise to the caller.
      // 本物のハンドルは解放するが、呼び出し側には Promise を見せない。
      void Promise.resolve(handle.close()).catch(() => {});
      return undefined;
    },
  } as unknown as Dir;
}

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

// 【補足】Windows ではスキップする（describe.skipIf は条件が真なら describe 全体を飛ばす）。
// コピー結果のシンボリックリンク件数がすべて 0 で、ファイル内容が正しくコピーされていれば、
// close() の戻り値に依存せず処理が完了したことになる。
describe.skipIf(process.platform === 'win32')(
  'copyPluginTree on a runtime whose Dir.close() is not thenable',
  () => {
    it('copies the tree instead of throwing a TypeError', async () => {
      const root = await mkdtemp(join(tmpdir(), 'plugin-copy-bun-close-'));
      tempDirs.push(root);
      const source = join(root, 'source');
      const destination = join(root, 'destination');
      await mkdir(join(source, 'commands'), { recursive: true });
      await writeFile(join(source, 'plugin.json'), '{"name":"demo"}');
      await writeFile(join(source, 'commands', 'audit.md'), '# audit');

      const result = await copyPluginTree(source, destination);

      expect(result).toEqual({
        rewrittenSymlinks: 0,
        materializedSymlinks: 0,
        skippedSymlinks: 0,
      });
      expect(await readFile(join(destination, 'plugin.json'), 'utf8')).toBe(
        '{"name":"demo"}',
      );
      expect(
        await readFile(join(destination, 'commands', 'audit.md'), 'utf8'),
      ).toBe('# audit');
    });
  },
);
