/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment node

import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { readZipEntries, scanZipArtifact } from './artifact-scan.js';
import { packageExtension } from './package-extension.js';

// packageExtension shells out to the system `zip` binary, which is absent on
// Windows images and minimal Linux runners; skip there instead of failing.
//
// 日本語
// packageExtension はシステムの `zip` コマンドを呼び出す。zip は Windows のイメージや最小構成の
// Linux ランナーには無いので、そこでは失敗させずにスキップする。
//
// 【補足】このファイルの役割: package-extension.js（ビルド済み拡張 dist/extension を配布用 zip にまとめる処理）のテスト。
// - 再パッケージ時に古いファイルが zip に残らないこと
// - store: true（Chrome Web Store 向け）では manifest.json の key を取り除いた別ディレクトリ（staged）に
//   コピーしてから zip にすること、通常ビルドでは key を残すこと
// - 不正な入力（未ビルド・空・ファイル・自分自身へのコピー）を、既存の staged ビルドを壊す前に拒否すること
// - 作った zip を artifact-scan.js の scanZipArtifact で検査できること
const zipAvailable = () =>
  spawnSync('zip', ['--version'], { stdio: 'ignore' }).status === 0;

describe.skipIf(!zipAvailable())('packageExtension', () => {
  // 【補足】1 回目に stale.js を含めて zip を作り、ソースから削除して current.js を追加後に再作成。
  // zip に追記するのではなく作り直すので、zip 内は current.js だけになるべき。
  it('recreates the archive without stale entries', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'qwen-extension-package-'));
    const source = path.join(root, 'extension');
    const archive = path.join(root, 'extension.zip');
    try {
      mkdirSync(source, { recursive: true });
      writeFileSync(path.join(source, 'stale.js'), 'stale');
      await packageExtension({ source, archive });

      rmSync(path.join(source, 'stale.js'));
      writeFileSync(path.join(source, 'current.js'), 'current');
      await packageExtension({ source, archive });

      const entries = await readZipEntries(archive);
      expect(entries.map((entry) => entry.name)).toEqual(['current.js']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('drops the manifest key for a store build and keeps it otherwise', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'qwen-extension-store-'));
    const source = path.join(root, 'extension');
    const archive = path.join(root, 'extension.zip');
    const manifest = { name: 'Qwen Code', version: '1.2.3.4', key: 'PUBKEY' };
    try {
      mkdirSync(source, { recursive: true });
      writeFileSync(
        path.join(source, 'manifest.json'),
        JSON.stringify(manifest),
      );

      await packageExtension({
        source,
        archive,
        store: true,
        staged: path.join(root, 'store-extension'),
      });
      const stored = await readZipEntries(archive);
      const storeManifest = JSON.parse(
        String(stored.find((entry) => entry.name === 'manifest.json').content),
      );
      // The store rejects an upload carrying a key, and everything else about
      // the build has to survive the staging copy.
      // ストアは key を含むアップロードを拒否する。また、それ以外のビルド内容はステージング用コピーでも失われてはならない。
      // 【補足】manifest.json の key は開発時に拡張 ID を固定するための公開鍵。ストアでは ID をストア側が管理する。
      expect(storeManifest).toEqual({ name: 'Qwen Code', version: '1.2.3.4' });

      await packageExtension({ source, archive });
      const unpacked = await readZipEntries(archive);
      expect(
        JSON.parse(
          String(
            unpacked.find((entry) => entry.name === 'manifest.json').content,
          ),
        ),
      ).toEqual(manifest);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // Everything stageStoreBuild does after these checks is destructive, so a
  // source that is not a build has to be refused before the staged copy goes.
  //
  // 日本語
  // これらのチェックの後に stageStoreBuild が行う処理はすべて破壊的（既存の staged を消す）なので、
  // ビルドではないソースは staged のコピーが消される前に拒否しなければならない。
  // 【補足】「存在しない」「空ディレクトリ」「ファイル」の 3 パターンを it.each で検証する。
  // `mkdirSync(...) ?? path` は mkdirSync の戻り値が undefined のとき右辺（パス）を返す、ディレクトリ作成とパス返却を 1 式で行う小技。
  it.each([
    ['missing', (root) => path.join(root, 'never-built')],
    [
      'empty',
      (root) => mkdirSync(path.join(root, 'empty')) ?? path.join(root, 'empty'),
    ],
    [
      'a file',
      (root) =>
        writeFileSync(path.join(root, 'plain'), 'x') ??
        path.join(root, 'plain'),
    ],
  ])(
    'refuses a source that is %s without touching the staged build',
    async (_label, makeSource) => {
      const root = mkdtempSync(path.join(os.tmpdir(), 'qwen-extension-miss-'));
      const staged = path.join(root, 'store-extension');
      try {
        mkdirSync(staged, { recursive: true });
        writeFileSync(path.join(staged, 'keep.js'), 'previous build');

        await expect(
          packageExtension({
            source: makeSource(root),
            archive: path.join(root, 'extension.zip'),
            store: true,
            staged,
          }),
        ).rejects.toThrow(/Nothing to package: .* has no manifest\.json/);

        // The previous build survives: the failure must not be destructive.
        // 以前のビルドは残っている: 失敗が破壊的であってはならない。
        expect(readFileSync(path.join(staged, 'keep.js'), 'utf8')).toBe(
          'previous build',
        );
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it('refuses to stage a build onto itself', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'qwen-extension-self-'));
    const staged = path.join(root, 'store-extension');
    try {
      mkdirSync(staged, { recursive: true });
      writeFileSync(path.join(staged, 'manifest.json'), '{"key":"PUB"}');

      await expect(
        packageExtension({
          source: staged,
          archive: path.join(root, 'extension.zip'),
          store: true,
          staged,
        }),
      ).rejects.toThrow(/Refusing to stage .* onto itself/);

      // Aliasing used to delete the build and then fail on the copy.
      // 以前は source と staged が同じ場所を指す（エイリアス）と、ビルドを削除した後でコピーに失敗していた。
      expect(existsSync(path.join(staged, 'manifest.json'))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // 【補足】package-extension が作る zip を artifact-scan の scanZipArtifact で読めること（両スクリプトの連携）を確認する。
  it('lets the release scanner inspect the packaged contents', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'qwen-extension-scan-'));
    const source = path.join(root, 'extension');
    const archive = path.join(root, 'extension.zip');
    try {
      mkdirSync(source, { recursive: true });
      writeFileSync(path.join(source, 'adapter.js'), 'class McpContext {}');
      await packageExtension({ source, archive });

      await expect(scanZipArtifact(archive)).resolves.toEqual([
        {
          file: `${archive}:adapter.js`,
          signature: 'class McpContext',
        },
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
