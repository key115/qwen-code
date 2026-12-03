/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: visual-capture-store.ts の LiveVisualCaptureStore の単体テスト。
// Live でブラウザ Host から届いた画面キャプチャ（JPEG）をデーモンが一時保存する仕組みについて、
// 保存先の安全性（他ユーザーから読めない・シンボリックリンク不可）、ファイル名の一意性、
// TTL（60 秒）経過後の自動削除、前回実行の残骸掃除、dispose（シャットダウン）時の後片付けを検証する。
// 本体の呼び出し元は live-host-coordinator.ts。実ファイルシステム上の一時ディレクトリで動かす。
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LiveVisualCaptureStore } from './visual-capture-store.js';

const cleanup: string[] = [];
// 【補足】JPEG の先頭（SOI: FF D8）と末尾（EOI: FF D9）を持つだけの最小ダミー画像バイト列。
const IMAGE = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 0xff, 0xd9]);

// 【補足】偽タイマーを使ったテストの後に実タイマーへ戻し、作った一時ディレクトリを削除する。
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(
    cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

async function scratch(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'live-capture-store-'));
  cleanup.push(directory);
  return directory;
}

describe('LiveVisualCaptureStore', () => {
  // 【補足】指定ディレクトリ直下に、ストア自身が決めた名前で画像がそのまま書かれること、
  // そしてファイル・ディレクトリとも group/other の権限ビット（0o077）が立っていない＝本人以外読めないことを確認。
  // キャプチャには画面内容（機密情報の可能性）が含まれるため、権限の確認は重要。
  it('writes the image into a private directory under a name it chooses', async () => {
    const base = await scratch();
    const directory = join(base, 'captures');
    const store = new LiveVisualCaptureStore(directory);

    const path = await store.store(IMAGE);

    expect(dirname(path)).toBe(directory);
    await expect(readFile(path)).resolves.toEqual(IMAGE);
    const stat = await lstat(path);
    expect(stat.isFile()).toBe(true);
    if (process.platform !== 'win32') {
      expect(stat.mode & 0o077).toBe(0);
      expect((await lstat(directory)).mode & 0o077).toBe(0);
    }
    store.dispose();
  });

  // 【補足】同じ内容を 2 回保存しても別パスになる（ランダム UUID 名）ので、上書き事故が起きない。
  it('gives every capture its own path', async () => {
    const store = new LiveVisualCaptureStore(join(await scratch(), 'captures'));

    const first = await store.store(IMAGE);
    const second = await store.store(IMAGE);

    expect(first).not.toBe(second);
    store.dispose();
  });

  it.skipIf(process.platform === 'win32')(
    // 【補足】既存ディレクトリが 0o755（他人も読める）なら、保存を拒否して 'is not private' で失敗すること。
    // POSIX 権限が意味を持たない Windows ではスキップ（it.skipIf）。
    'refuses a capture directory anyone else can read',
    async () => {
      const base = await scratch();
      const directory = join(base, 'captures');
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await chmod(directory, 0o755);
      const store = new LiveVisualCaptureStore(directory);

      await expect(store.store(IMAGE)).rejects.toThrow('is not private');
      store.dispose();
    },
  );

  it.skipIf(process.platform === 'win32')(
    // 【補足】保存先がシンボリックリンクなら、リンク先が 0o700 でも拒否する。
    // 第三者がリンクを仕込んで書き込み先を別の場所に向ける攻撃を防ぐため。
    'refuses a capture directory that is a symlink elsewhere',
    async () => {
      const base = await scratch();
      const real = join(base, 'real');
      await mkdir(real, { mode: 0o700 });
      const linked = join(base, 'captures');
      await symlink(real, linked);
      const store = new LiveVisualCaptureStore(linked);

      // `mkdir -p` is happy with an existing symlink to a directory, so the
      // lstat is what stands between a capture and a path someone else aimed.
      // 日本語: `mkdir -p` はディレクトリを指す既存のシンボリックリンクがあってもエラーにしない。
      // そのため、キャプチャが他人の仕向けたパスへ書かれるのを防いでいるのは lstat（リンク自体を調べる）による検査である。
      await expect(store.store(IMAGE)).rejects.toThrow('is not private');
      store.dispose();
    },
  );

  // 【補足】偽タイマーで 60 秒（CAPTURE_FILE_TTL_MS）進めると、ツールが読み終えた想定でファイルが削除されること。
  // 削除は非同期 I/O なので vi.waitFor で消えるまで待つ。
  it('removes a capture once it has had time to be read', async () => {
    vi.useFakeTimers();
    const store = new LiveVisualCaptureStore(join(await scratch(), 'captures'));

    const path = await store.store(IMAGE);
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(async () => {
      await expect(readFile(path)).rejects.toThrow();
    });
    store.dispose();
  });

  // 【補足】更新時刻を 1 時間前にした古いファイル（前回のデーモンが残したもの）が、
  // 次回の保存時に掃除されること（STALE_CAPTURE_AGE_MS = 5 分より古いものが対象）。
  it('sweeps captures an earlier run left behind', async () => {
    const base = await scratch();
    const directory = join(base, 'captures');
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const stale = join(directory, 'stale.jpg');
    await writeFile(stale, IMAGE, { mode: 0o600 });
    const old = new Date(Date.now() - 60 * 60_000);
    await utimes(stale, old, old);
    const store = new LiveVisualCaptureStore(directory);

    await store.store(IMAGE);

    await expect(readFile(stale)).rejects.toThrow();
    store.dispose();
  });

  it('leaves nothing behind when it is disposed mid-write', async () => {
    const directory = join(await scratch(), 'captures');
    const store = new LiveVisualCaptureStore(directory);
    // A capture in flight is not yet registered for cleanup, so disposing
    // cannot have removed it; it has to undo itself.
    // 日本語: 書き込み途中のキャプチャはまだ後片付け対象に登録されていないので、dispose はそれを消せない。
    // 書き込み処理自身が後始末（取り消し）しなければならない。
    // 【補足】store() を await せずに dispose() を呼び、Promise が 'shutting down' で reject され、ディレクトリが空になることを確認する。
    const pending = store.store(IMAGE);
    store.dispose();

    await expect(pending).rejects.toThrow('shutting down');
    await vi.waitFor(async () => {
      await expect(readdir(directory)).resolves.toEqual([]);
    });
  });

  it('refuses a capture asked for after shutdown without touching the disk', async () => {
    const directory = join(await scratch(), 'captures');
    const store = new LiveVisualCaptureStore(directory);
    store.dispose();

    await expect(store.store(IMAGE)).rejects.toThrow('shutting down');
    // The rejection alone is also produced by the post-write undo, so it is
    // the absence of I/O that pins the pre-write guard: a store that is done
    // does not so much as create its directory.
    // 日本語: reject されること自体は「書き込み後の取り消し」でも起きるので、それだけでは区別できない。
    // 書き込み前のガードを確かめる決め手は「I/O が一切起きないこと」で、終了済みのストアはディレクトリすら作らない。
    await expect(lstat(directory)).rejects.toThrow();
  });

  // 【補足】TTL 前でも、デーモン終了（dispose）時には保持中のキャプチャをすべて削除すること。
  it('removes what it still holds when the daemon shuts down', async () => {
    const directory = join(await scratch(), 'captures');
    const store = new LiveVisualCaptureStore(directory);
    await store.store(IMAGE);
    await store.store(IMAGE);

    store.dispose();

    await vi.waitFor(async () => {
      await expect(readdir(directory)).resolves.toEqual([]);
    });
  });
});
