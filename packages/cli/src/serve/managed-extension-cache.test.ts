/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import * as tar from 'tar';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ManagedExtensionCache } from './managed-extension-cache.js';

// 【補足】このファイルの役割: managed-extension-cache.ts の ManagedExtensionCache（拡張機能パッケージの
// tar.gz キャッシュ）の単体テスト。実際に一時ディレクトリへ tar.gz を作り、アップロード（upload）・
// 展開（materialize）・検証（verifyMaterialized）・修復（restoreMaterialized）の安全性を確認する。
// 主な観点: 展開ディレクトリは毎回別物で上書きされない／ダイジェスト不一致や破損は拒否し痕跡を残さない／
// シンボリックリンク入りアーカイブは拒否／途中で切れたアップロードは一時ファイルを掃除する。

// 【補足】テストごとに新しい一時ディレクトリを作り、終了後に丸ごと削除する（テスト間の干渉防止）。
let temporary: string;
beforeEach(async () => {
  temporary = await fs.mkdtemp(
    path.join(os.tmpdir(), 'managed-package-cache-'),
  );
});
afterEach(async () => {
  await fs.rm(temporary, { force: true, recursive: true });
});

// 【補足】テスト用の拡張機能パッケージ（qwen-extension.json と skills/script.sh）を tar.gz に固め、
// そのバイト列と SHA-256 ダイジェスト（キャッシュのキー）を返す。link=true なら、パッケージ外
// （/etc/passwd）を指すシンボリックリンクも含めて、危険なアーカイブを作る。
async function archive(link = false) {
  const source = path.join(temporary, 'source');
  await fs.mkdir(source);
  await fs.writeFile(
    path.join(source, 'qwen-extension.json'),
    '{"name":"test"}',
  );
  await fs.mkdir(path.join(source, 'skills'));
  await fs.writeFile(path.join(source, 'skills', 'script.sh'), 'echo test');
  if (link) await fs.symlink('/etc/passwd', path.join(source, 'outside'));
  const file = path.join(temporary, 'package.tar.gz');
  await tar.c({ cwd: source, file, gzip: true }, ['.']);
  const bytes = await fs.readFile(file);
  return { bytes, digest: createHash('sha256').update(bytes).digest('hex') };
}

describe('ManagedExtensionCache', () => {
  // 【補足】展開結果にパッケージの全ファイル（skills 配下のスクリプト含む）が残ること、そして
  // 同時に 2 回展開しても、後から再展開しても、毎回別のディレクトリになり既存の展開（first）を
  // 上書きしないことを検証。別セッションが使用中のファイルを書き換えないための性質。
  it('retains full package resources and never replaces another materialization', async () => {
    const { bytes, digest } = await archive();
    const cache = new ManagedExtensionCache(path.join(temporary, 'cache'));
    await cache.upload(digest, Readable.from(bytes));
    const first = await cache.materialize(digest);
    expect(
      await fs.readFile(path.join(first, 'skills/script.sh'), 'utf8'),
    ).toBe('echo test');
    const [concurrentA, concurrentB] = await Promise.all([
      cache.materialize(digest),
      cache.materialize(digest),
    ]);
    expect(concurrentA).not.toBe(concurrentB);
    const second = await cache.materialize(digest);
    expect(second).not.toBe(first);
    expect(
      await fs.readFile(path.join(first, 'skills/script.sh'), 'utf8'),
    ).toBe('echo test');
  });

  // 【補足】ピン留めされた展開パス（pinned）の修復を検証する。手順:
  // 1. 展開ディレクトリを削除 → restoreMaterialized で同じパスに復元され、検証に通る。
  // 2. ファイルを書き換える → verifyMaterialized が 'drifted'（内容のずれ）で失敗し、restore で元に戻る。
  // 3. キャッシュ内のアーカイブ自体を壊す → restore は 'digest' エラーで拒否し、pinned は書き換えない
  //    （検証できないアーカイブから修復しない）。別の展開（sibling）は影響を受けない。
  // 4. キャッシュディレクトリ外のパスを指定 → 'scope' エラーで拒否し、そのディレクトリを消さない。
  it('repairs missing or drifted assets at the identical path only from a verified archive', async () => {
    const { bytes, digest } = await archive();
    const cache = new ManagedExtensionCache(path.join(temporary, 'cache'));
    await cache.upload(digest, Readable.from(bytes));
    const pinned = await cache.materialize(digest);
    await fs.rm(pinned, { recursive: true });
    await cache.restoreMaterialized(digest, pinned);
    await expect(
      cache.verifyMaterialized(digest, pinned),
    ).resolves.toBeUndefined();
    await fs.writeFile(path.join(pinned, 'skills/script.sh'), 'changed');
    await expect(cache.verifyMaterialized(digest, pinned)).rejects.toThrow(
      'drifted',
    );
    await cache.restoreMaterialized(digest, pinned);
    expect(
      await fs.readFile(path.join(pinned, 'skills/script.sh'), 'utf8'),
    ).toBe('echo test');
    const sibling = await cache.materialize(digest);
    await fs.writeFile(path.join(pinned, 'skills/script.sh'), 'changed again');
    await fs.writeFile(
      path.join(cache.directory, `${digest}.tar.gz`),
      'corrupt',
    );
    await expect(cache.restoreMaterialized(digest, pinned)).rejects.toThrow(
      'digest',
    );
    expect(
      await fs.readFile(path.join(pinned, 'skills/script.sh'), 'utf8'),
    ).toBe('changed again');
    await expect(
      cache.verifyMaterialized(digest, sibling),
    ).resolves.toBeUndefined();
    const outside = path.join(temporary, `${digest}-${'a'.repeat(36)}`);
    await fs.mkdir(outside);
    await expect(cache.restoreMaterialized(digest, outside)).rejects.toThrow(
      'scope',
    );
    expect(await fs.stat(outside)).toBeDefined();
  });

  // 【補足】宣言したダイジェスト（'0' x 64）と中身が一致しないアップロードは拒否し、キャッシュに何も残さないことを検証。
  it('rejects corrupt uploads without leaving a cache artifact', async () => {
    const { bytes } = await archive();
    const cachePath = path.join(temporary, 'cache');
    const cache = new ManagedExtensionCache(cachePath);
    await expect(
      cache.upload('0'.repeat(64), Readable.from(bytes)),
    ).rejects.toThrow('digest');
    expect(await fs.readdir(cachePath)).toEqual([]);
  });

  // 【補足】シンボリックリンクを含むアーカイブは、展開前（アップロード時）に拒否されることを検証。
  // リンク経由でパッケージ外のファイル（/etc/passwd 等）を読ませる攻撃を防ぐため。
  it('rejects links before materializing a directory', async () => {
    const { bytes, digest } = await archive(true);
    const cachePath = path.join(temporary, 'cache');
    const cache = new ManagedExtensionCache(cachePath);
    await expect(cache.upload(digest, Readable.from(bytes))).rejects.toThrow();
    expect(await fs.readdir(cachePath)).toEqual([]);
  });

  // 【補足】途中まで送ってから例外を投げる非同期ジェネレーターで「接続切れ」を再現し、
  // upload がそのエラーで失敗し、一時ファイル（.upload-<UUID>）を残さないことを検証。
  it('cleans up an interrupted stream', async () => {
    const cachePath = path.join(temporary, 'cache');
    const cache = new ManagedExtensionCache(cachePath);
    const stream = Readable.from(
      (async function* () {
        yield Buffer.from('partial');
        throw new Error('disconnected');
      })(),
    );
    await expect(cache.upload('0'.repeat(64), stream)).rejects.toThrow(
      'disconnected',
    );
    expect(await fs.readdir(cachePath)).toEqual([]);
  });
});
