/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: sessionCleanup.ts の cleanupWebFetchSources() のユニットテスト。
// WebFetch ツールが取得したページ本文は `<設定ルート>/tmp/<プロジェクト>/tool-outputs/<セッション>/webfetch-*.md`
// に保存される。これを放置するとディスクが膨らむため、起動時（utils/deferredStartupTasks.ts）に
// 7 日（WEB_FETCH_RETENTION_MS）より古いファイルを削除する。ここでは次を検証する:
//   - 期限切れの webfetch-*.md だけを全プロジェクト横断で削除し、それ以外は残す
//   - 対象ディレクトリが無くても失敗せず、余計なメタデータも作らない
//   - 一部の削除に失敗しても残りを続行し、失敗件数を報告する
//   - シンボリックリンク経由で設定ルート外のファイルを消さない（安全対策）
// 実ファイルシステムの一時ディレクトリで実行し、削除失敗だけ fs.unlink のモックで再現する。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { cleanupWebFetchSources } from './sessionCleanup.js';

// 【補足】unlink だけを「本物を呼ぶ vi.fn」に包み、テストごとに失敗させる実装へ差し替えられるようにする。
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, unlink: vi.fn(actual.unlink) };
});

// 【補足】1 日のミリ秒数。now は秒単位に切り捨て、ファイル時刻（utimes）の精度差で境界判定がぶれないようにしている。
const DAY = 86400000;
describe('WebFetch source cleanup', () => {
  let root: string;
  const now = Math.floor(Date.now() / 1000) * 1000;
  // 【補足】unlink を毎回本物の実装に戻し、realpath で macOS の /var → /private/var のような
  // シンボリックリンクを解決した一時ルートを作る（パス比較を安定させるため）。
  beforeEach(async () => {
    vi.mocked(fs.unlink).mockImplementation(
      (await vi.importActual<typeof fs>('node:fs/promises')).unlink,
    );
    root = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'webfetch-cleanup-')),
    );
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(root, { recursive: true, force: true });
  });
  // 【補足】指定プロジェクト・経過時間・ファイル名で WebFetch 保存ファイルを作り、更新時刻を age だけ過去にする。
  // 既定は 8 日前（＝期限切れ）の webfetch-<UUID>.md。
  async function source(
    project = 'project',
    age = 8 * DAY,
    name = `webfetch-${randomUUID()}.md`,
  ) {
    const file = path.join(
      root,
      'tmp',
      project,
      'tool-outputs',
      'session-source',
      name,
    );
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, 'body');
    await fs.utimes(file, new Date(now - age), new Date(now - age));
    return file;
  }

  // 【補足】8 日前のファイル（2 プロジェクト分）だけが削除され、ちょうど 7 日・6 日前のもの、
  // 名前が webfetch-*.md でないもの、親ディレクトリは残ることを確認する。
  // 旧方式の「生存中セッションの所有者記録」（.webfetch-source-maintenance 配下）があっても、
  // 現在は期限だけで判断する（所有者記録に引きずられない）ことも合わせて確認している。
  it('cleans only expired page files across projects, regardless of legacy live owners', async () => {
    const old = await source();
    const other = await source('other');
    const boundary = await source('project', 7 * DAY);
    const recent = await source('project', 6 * DAY);
    const unrelated = await source('project', 8 * DAY, 'shell-output.txt');
    const owner = path.join(
      root,
      '.webfetch-source-maintenance',
      'sessions',
      'source',
    );
    await fs.mkdir(owner, { recursive: true });
    await fs.writeFile(path.join(owner, `${process.pid}-legacy`), '');
    expect(await cleanupWebFetchSources(root, now)).toMatchObject({
      deleted: 2,
      failed: 0,
    });
    for (const file of [old, other])
      await expect(fs.stat(file)).rejects.toMatchObject({ code: 'ENOENT' });
    for (const file of [boundary, recent, unrelated, path.dirname(old)])
      await expect(fs.stat(file)).resolves.toBeDefined();
  });

  // 【補足】tmp ディレクトリがまだ無い新規環境でもエラーにならず、何も作成しないこと。
  it('tolerates an absent temp directory and creates no maintenance metadata', async () => {
    expect(await cleanupWebFetchSources(root, now)).toMatchObject({
      deleted: 0,
      failed: 0,
    });
    expect(await fs.readdir(root)).toEqual([]);
  });

  // 【補足】1 ファイルの削除が権限エラー（EACCES）でも処理を止めず残りを削除し、failed: 1 を返すこと。
  // 失敗件数は次回起動時に再試行するかどうかの判断に使われる。
  it('continues after deletion failure and reports failure for startup retry', async () => {
    const failed = await source();
    await source('other');
    const { unlink } = await vi.importActual<typeof fs>('node:fs/promises');
    vi.mocked(fs.unlink).mockImplementation(async (file) => {
      if (file === failed)
        throw Object.assign(new Error('denied'), { code: 'EACCES' });
      await unlink(file);
    });
    expect(await cleanupWebFetchSources(root, now)).toMatchObject({
      deleted: 1,
      failed: 1,
    });
    await expect(fs.stat(failed)).resolves.toBeDefined();
  });

  // 【補足】シンボリックリンクの安全性テスト（Windows はシンボリックリンク作成に権限が要るため除外）。
  //   1. 設定ルート自体がリンク（alias）なのは許可し、その中の本物の期限切れファイル 1 件は削除する
  //   2. tmp 配下のプロジェクト・tool-outputs・セッション・ファイルがリンクで外部を指していても辿らない
  //      → 外部ディレクトリの external ファイルは削除されずに残る
  //   3. tmp ディレクトリ自体がリンクになっている場合も辿らず、削除 0 件
  // リンクを辿ってしまうと、ユーザーの無関係なファイルを消す危険があるため重要な検証。
  it.skipIf(process.platform === 'win32')(
    'allows a linked config root but skips child directory and file links',
    async () => {
      const outside = await fs.mkdtemp(
        path.join(os.tmpdir(), 'webfetch-outside-'),
      );
      const alias = `${root}-alias`;
      try {
        const old = await source();
        const external = path.join(outside, `webfetch-${randomUUID()}.md`);
        await fs.writeFile(external, 'external');
        await fs.utimes(
          external,
          new Date(now - 8 * DAY),
          new Date(now - 8 * DAY),
        );
        await fs.symlink(outside, path.join(root, 'tmp', 'linked-project'));
        await fs.symlink(
          outside,
          path.join(root, 'tmp', 'project', 'tool-outputs', 'session-linked'),
        );
        await fs.mkdir(path.join(root, 'tmp', 'linked-outputs'));
        await fs.symlink(
          outside,
          path.join(root, 'tmp', 'linked-outputs', 'tool-outputs'),
        );
        await fs.symlink(
          external,
          path.join(path.dirname(old), `webfetch-${randomUUID()}.md`),
        );
        await fs.symlink(root, alias);
        expect(await cleanupWebFetchSources(alias, now)).toMatchObject({
          deleted: 1,
          failed: 0,
        });
        expect(await fs.readFile(external, 'utf8')).toBe('external');
        // Even the tmp directory itself must not redirect the scan.
        // tmp ディレクトリ自体からも探索先を変更できないようにする。
        await fs.rename(path.join(root, 'tmp'), path.join(root, 'saved-tmp'));
        await fs.symlink(path.join(root, 'saved-tmp'), path.join(root, 'tmp'));
        expect(await cleanupWebFetchSources(root, now)).toMatchObject({
          deleted: 0,
          failed: 0,
        });
      } finally {
        await fs.unlink(alias).catch(() => {});
        await fs.rm(outside, { recursive: true, force: true });
      }
    },
  );
});
