/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fsSync from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  atomicWriteFile,
  atomicWriteFileSync,
  atomicWriteJSON,
  renameWithRetry,
  renameWithRetrySync,
} from './atomicFileWrite.js';
import { arePermissionBitsEnforced } from '../test-utils/permission-bits.js';

// 【補足】このファイルの役割: atomicFileWrite.ts（ファイルを「アトミックに」書き込むユーティリティ）の単体テスト。
// アトミック書き込みとは「同じディレクトリに一時ファイルを書き → rename で対象と置き換える」方式で、
// 書き込み途中でクラッシュしても対象ファイルが中途半端な内容にならない（古い内容か新しい内容のどちらか）。
// 設定ファイル・認証情報（OAuth トークン等）・セッション記録の保存などで広く使われる。
// 主に次の観点を、本物の一時ディレクトリ上のファイル操作で検証している:
// 1. 基本動作（文字列 / Buffer / JSON、上書き、一時ファイルが残らないこと）
// 2. パーミッション（既存の mode の維持、mode / forceMode 指定）
// 3. シンボリックリンク（リンク先の実ファイルへ書く / noFollow でリンク自体を置き換える）
// 4. 所有者が異なるファイルへの「その場書き込み（in-place）」へのフォールバック
// 5. rename のリトライ（指数バックオフ）と、別ファイルシステム間（EXDEV）での直接書き込みへのフォールバック
// node:fs の ESM エクスポートは vitest でスパイできないため、本番関数の最後の引数に
// 「seam（差し替え口）」として rename / writeFile などの実装を注入して失敗を再現している。

// 【補足】seam（テスト用の差し替え口）の型を、本番関数の引数型から取り出している。
// Parameters<typeof f>[3] は「関数 f の 4 番目の引数の型」、NonNullable は undefined/null を除く型。
// 本番側の型定義を変えればテスト側も自動で追従する（型の二重管理を避ける）。

type AsyncSeams = NonNullable<Parameters<typeof atomicWriteFile>[3]>;
type SyncSeams = NonNullable<Parameters<typeof atomicWriteFileSync>[3]>;
type WriteOptions = Parameters<typeof atomicWriteFile>[2];

// 【補足】itPosix: Windows ではスキップする it（パーミッションやシンボリックリンク・FIFO などが POSIX 前提のため）。
const itPosix = it.skipIf(process.platform === 'win32');
// Ownership tests fake another user through process.geteuid.
// 所有者に関するテストは、process.geteuid を差し替えて別ユーザーを装う。
const itOtherUser = it.skipIf(
  // eslint-disable-next-line vitest/valid-title -- a skip condition, not a title
  process.platform === 'win32' || typeof process.geteuid !== 'function',
);

/** A Node-style fs error: an Error carrying `code`. （Node 形式の fs エラー: `code` を持つ Error。） */
function errno(code: string, message = code): NodeJS.ErrnoException {
  const e: NodeJS.ErrnoException = new Error(message);
  e.code = code;
  return e;
}
/** Seam stand-ins that throw a fresh `errno(code, message)` on every call. （呼ばれるたびに新しい `errno(code, message)` を投げる、seam の代役。） */
const failAsync =
  (code: string, message?: string) => async (): Promise<never> => {
    throw errno(code, message);
  };
const failSync = (code: string, message?: string) => (): never => {
  throw errno(code, message);
};

// 【補足】各テストで共有する一時ディレクトリと、よく使う操作の短縮ヘルパー。
// modeOf は stat の mode から下位 9 ビット（rwxrwxrwx のパーミッション部分）だけを取り出す。
let tmpDir: string;
const tmp = (...segments: string[]) => path.join(tmpDir, ...segments);
const read = (filePath: string) => fsSync.readFileSync(filePath, 'utf-8');
const ls = () => fsSync.readdirSync(tmpDir);
const modeOf = (filePath: string) => fsSync.statSync(filePath).mode & 0o777;

/** Gives each test of the calling describe a fresh temp dir. （呼び出し元の describe 内の各テストに、新しい一時ディレクトリを用意する。） */
function useTmpDir(prefix: string) {
  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  });
  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });
}

/** Writes tmp/`name`, optionally chmod-ing it, and returns its path. （tmp/`name` を書き込み、必要なら chmod して、そのパスを返す。） */
function existing(name: string, content: string, mode?: number) {
  const filePath = tmp(name);
  fsSync.writeFileSync(filePath, content);
  if (mode !== undefined) fsSync.chmodSync(filePath, mode);
  return filePath;
}

/** Writes tmp/`realName` and points the symlink tmp/`linkName` at it. （tmp/`realName` を書き込み、シンボリックリンク tmp/`linkName` をそこへ向ける。） */
function placeLink(realName: string, linkName: string, content: string) {
  const real = existing(realName, content);
  const link = tmp(linkName);
  fsSync.symlinkSync(real, link);
  return { real, link };
}

/** Runs `fn` while process.geteuid reports a uid other than `uid`. （process.geteuid が `uid` 以外の uid を返す状態で `fn` を実行する。） */
// 【補足】実行ユーザー（実効 UID）とファイル所有者が異なる状況を再現する。
// root 権限なしで別ユーザーのファイルを作れないため、逆に「自分が別人だと名乗る」ことで同じ判定経路を通す。
// finally で必ず元の geteuid に戻し、他のテストへ影響を残さない。
async function asOtherUser<T>(uid: number, fn: () => Promise<T>) {
  const realGeteuid = process.geteuid!;
  process.geteuid = () => uid + 1;
  try {
    return await fn();
  } finally {
    process.geteuid = realGeteuid;
  }
}

// Frozen, so no test can leak a mutation into another.
// 凍結（freeze）しておくことで、どのテストも別のテストへ変更を漏らせないようにする。
// 【補足】noFollow: true は「シンボリックリンクをたどらず、リンク自体を通常ファイルで置き換える」指定。
const NO_FOLLOW_600 = Object.freeze({ noFollow: true, mode: 0o600 });

/** Writes 'NEW' to `target` while the rename seam fails with EXDEV. （rename の seam が EXDEV で失敗する状態で、`target` に 'NEW' を書き込む。） */
// 【補足】EXDEV は「別デバイス（ファイルシステム）間の rename はできない」エラー。
// この場合 atomicWriteFile は一時ファイルからの rename をあきらめ、対象へ直接書き込むフォールバックに入る。
const writeExdev = (
  target: string,
  options: WriteOptions,
  seams: AsyncSeams = {},
) =>
  atomicWriteFile(target, 'NEW', options, {
    rename: failAsync('EXDEV'),
    ...seams,
  });
const writeExdevSync = (
  target: string,
  options: WriteOptions,
  seams: SyncSeams = {},
) =>
  atomicWriteFileSync(target, 'NEW', options, {
    rename: failSync('EXDEV'),
    ...seams,
  });

/** noFollow outcome: `link` became a regular file; `real` is untouched. （noFollow の結果: `link` は通常ファイルになり、`real` は変更されていない。） */
function expectLinkReplaced(link: string, real: string) {
  expect(fsSync.lstatSync(link).isSymbolicLink()).toBe(false);
  expect(read(link)).toBe('NEW');
  expect(read(real)).toBe('ORIGINAL');
}

// 【補足】atomicWriteJSON: オブジェクトを 2 スペースインデントの JSON にしてアトミックに書き込む。
describe('atomicWriteJSON', () => {
  useTmpDir('atomic-write-test-');

  it('should write valid JSON to the target file', async () => {
    const filePath = tmp('test.json');
    const data = { hello: 'world', count: 42 };
    await atomicWriteJSON(filePath, data);
    expect(JSON.parse(read(filePath))).toEqual(data);
  });

  it('should pretty-print with 2-space indent', async () => {
    const filePath = tmp('test.json');
    await atomicWriteJSON(filePath, { a: 1 });
    expect(read(filePath)).toBe(JSON.stringify({ a: 1 }, null, 2));
  });

  it('should overwrite existing file atomically', async () => {
    const filePath = tmp('test.json');
    await atomicWriteJSON(filePath, { version: 1 });
    await atomicWriteJSON(filePath, { version: 2 });
    expect(JSON.parse(read(filePath))).toEqual({ version: 2 });
  });

  it('should not leave temp files on success', async () => {
    await atomicWriteJSON(tmp('test.json'), { ok: true });
    expect(ls()).toEqual(['test.json']);
  });

  it('should throw if parent directory does not exist', async () => {
    const filePath = tmp('nonexistent', 'test.json');
    await expect(atomicWriteJSON(filePath, {})).rejects.toThrow();
  });
});

// 【補足】atomicWriteFile（非同期版）の基本動作・パーミッション・シンボリックリンク・所有者の扱いを検証する。
describe('atomicWriteFile', () => {
  useTmpDir('atomic-write-file-test-');

  it('should write string content to a new file', async () => {
    const filePath = tmp('test.txt');
    await atomicWriteFile(filePath, 'hello world');
    expect(read(filePath)).toBe('hello world');
  });

  it('should write Buffer content to a new file', async () => {
    const filePath = tmp('test.bin');
    const buf = Buffer.from([0xde, 0xad, 0xbe, 0xef]);
    await atomicWriteFile(filePath, buf);
    expect(fsSync.readFileSync(filePath)).toEqual(buf);
  });

  // 【補足】既存ファイルを置き換えても、元のパーミッション（例: 0600 = 所有者のみ読み書き）が維持されること。
  // 一時ファイルは新規作成なので、何もしなければ umask 既定（通常 0644）になり機密ファイルが他人に読めてしまう。
  itPosix('should preserve existing file permissions', async () => {
    const filePath = existing('test.txt', 'original', 0o600);
    await atomicWriteFile(filePath, 'updated');
    expect(modeOf(filePath)).toBe(0o600);
    expect(read(filePath)).toBe('updated');
  });

  itPosix('should apply explicit mode option for new files', async () => {
    const filePath = tmp('secret.txt');
    await atomicWriteFile(filePath, 'secret', { mode: 0o600 });
    expect(modeOf(filePath)).toBe(0o600);
  });

  it('should not leave temp files on success', async () => {
    await atomicWriteFile(tmp('test.txt'), 'content');
    expect(ls()).toEqual(['test.txt']);
  });

  it('should clean up temp file when write fails', async () => {
    // Writing to a path whose parent doesn't exist will fail （親ディレクトリが存在しないパスへの書き込みは失敗する）
    const filePath = tmp('nonexistent', 'test.txt');
    await expect(atomicWriteFile(filePath, 'data')).rejects.toThrow();
    expect(ls()).toEqual([]);
  });

  it('should overwrite existing file atomically', async () => {
    const filePath = tmp('test.txt');
    await atomicWriteFile(filePath, 'version 1');
    await atomicWriteFile(filePath, 'version 2');
    expect(read(filePath)).toBe('version 2');
  });

  it('should respect encoding option', async () => {
    const filePath = tmp('test.txt');
    await atomicWriteFile(filePath, 'café', { encoding: 'utf-8' });
    expect(read(filePath)).toBe('café');
  });

  // 【補足】シンボリックリンク経由の書き込みでは、リンク自体を通常ファイルで置き換えず、リンク先の実ファイルを更新する
  // （例: dotfiles 管理でリンクにしている設定ファイルのリンクが壊れないようにするため）。
  it('should resolve symlinks and write to the real target', async () => {
    const { real, link } = placeLink('real.txt', 'link.txt', 'original');

    await atomicWriteFile(link, 'updated via symlink');

    // The symlink still points to the real file, which holds the update.
    // シンボリックリンクは実ファイルを指したままで、実ファイルが更新内容を持っている。
    expect(fsSync.readlinkSync(link)).toBe(real);
    expect(read(real)).toBe('updated via symlink');
  });

  it('should write through a broken symlink without replacing it', async () => {
    const realFile = tmp('target.txt');
    const linkFile = tmp('broken-link.txt');
    // A symlink whose target does not exist yet.
    // リンク先がまだ存在しないシンボリックリンク（リンク切れ）。
    fsSync.symlinkSync(realFile, linkFile);

    await atomicWriteFile(linkFile, 'created via broken symlink');

    // The symlink still points to the target, now created with the content.
    // シンボリックリンクはリンク先を指したままで、リンク先が内容付きで新規作成されている。
    expect(fsSync.readlinkSync(linkFile)).toBe(realFile);
    expect(read(realFile)).toBe('created via broken symlink');
  });

  it('should resolve relative symlinks against the symlink directory', async () => {
    const realFile = existing('real.txt', 'original');
    const linkFile = tmp('link.txt');
    fsSync.symlinkSync('real.txt', linkFile); // relative target （相対パスのリンク先）

    await atomicWriteFile(linkFile, 'updated via relative symlink');

    // The symlink still exists; the real file holds the update.
    // シンボリックリンクは残っており、実ファイルが更新内容を持っている。
    expect(fsSync.readlinkSync(linkFile)).toBe('real.txt');
    expect(read(realFile)).toBe('updated via relative symlink');
  });

  it('should resolve multi-level symlink chains', async () => {
    const { real: realFile, link: linkA } = placeLink(
      'real.txt',
      'link-a.txt',
      'original',
    );
    const linkB = tmp('link-b.txt');
    fsSync.symlinkSync(linkA, linkB); // linkB → linkA → real （多段リンク）

    await atomicWriteFile(linkB, 'updated via chain');

    // Both symlinks still exist; the real file holds the update.
    // 両方のシンボリックリンクが残っており、実ファイルが更新内容を持っている。
    expect(fsSync.readlinkSync(linkB)).toBe(linkA);
    expect(fsSync.readlinkSync(linkA)).toBe(realFile);
    expect(read(realFile)).toBe('updated via chain');
  });

  it('should throw if parent directory does not exist', async () => {
    const filePath = tmp('no', 'such', 'dir', 'file.txt');
    await expect(atomicWriteFile(filePath, 'data')).rejects.toThrow();
  });

  it('should resolve relative symlink targets through directory symlinks', async () => {
    // realDir/file.txt → ../otherDir/target.txt (relative to its parent) and
    // linkDir → realDir; writing via linkDir/file.txt must resolve through
    // both. (A plain tmpDir/target.txt would come out the same under a
    // string-only dirname, hence this trickier setup.)
    //
    // 日本語
    // realDir/file.txt → ../otherDir/target.txt（親ディレクトリ基準の相対パス）、かつ linkDir → realDir。
    // linkDir/file.txt 経由で書き込むと、両方を解決しなければならない。
    // （単純な tmpDir/target.txt だと、文字列だけで dirname を取る誤った実装でも同じ結果になってしまうため、
    // あえてこの込み入った構成にしている。）
    const realDir = tmp('realDir');
    const otherDir = tmp('otherDir');
    const targetFile = path.join(otherDir, 'target.txt');
    const linkInRealDir = path.join(realDir, 'file.txt');
    const linkDir = tmp('linkDir');
    fsSync.mkdirSync(realDir);
    fsSync.mkdirSync(otherDir);
    fsSync.writeFileSync(targetFile, 'original');
    fsSync.symlinkSync('../otherDir/target.txt', linkInRealDir);
    fsSync.symlinkSync(realDir, linkDir); // directory symlink （ディレクトリへのシンボリックリンク）

    await atomicWriteFile(
      path.join(linkDir, 'file.txt'),
      'updated via dir symlink',
    );

    expect(read(targetFile)).toBe('updated via dir symlink');
    // Symlinks themselves stay intact (normalized for Windows separators).
    // シンボリックリンク自体はそのまま残っている（Windows の区切り文字の差は normalize で吸収）。
    expect(path.normalize(fsSync.readlinkSync(linkDir))).toBe(
      path.normalize(realDir),
    );
    expect(path.normalize(fsSync.readlinkSync(linkInRealDir))).toBe(
      path.normalize('../otherDir/target.txt'),
    );
  });

  // 【補足】inode はファイル実体の識別番号。rename で置き換えると新しい inode になり、
  // その場書き込み（in-place）なら同じ inode のままになる。これを「どちらの経路を通ったか」の目印に使う。
  itPosix(
    'should use atomic rename when ownership matches (inode changes)',
    async () => {
      const filePath = existing('mine.txt', 'original');
      const inoBefore = fsSync.statSync(filePath).ino;

      await atomicWriteFile(filePath, 'updated');

      // Atomic rename produces a new inode.
      // アトミックな rename では新しい inode になる。
      expect(fsSync.statSync(filePath).ino).not.toBe(inoBefore);
      expect(read(filePath)).toBe('updated');
    },
  );

  itOtherUser(
    'should fall back to in-place write when atomic rename would change ownership',
    async () => {
      // process.geteuid reports a uid other than the file's owner, so the
      // code detects rename would strip ownership and falls back to in-place
      // writeFile, which preserves the inode: our signal the fallback ran.
      // 日本語: process.geteuid がファイル所有者とは別の uid を返すので、コードは「rename すると所有者が
      // 剥がれる」（新しいファイルは実行ユーザーの所有になる）と判断し、その場での writeFile にフォールバックする。
      // その場書き込みは inode を保つので、それがフォールバックが動いた目印になる。
      const filePath = existing('shared.txt', 'original', 0o664);
      const { uid, ino } = fsSync.statSync(filePath);

      await asOtherUser(uid, () => atomicWriteFile(filePath, 'updated'));

      expect(read(filePath)).toBe('updated');
      const statAfter = fsSync.statSync(filePath);
      // In-place write keeps the inode (rename was skipped) and the
      // permissions, and leaves no temp file.
      // 日本語: その場書き込みでは inode（rename されていない）とパーミッションが保たれ、一時ファイルも残らない。
      expect(statAfter.ino).toBe(ino);
      expect(statAfter.mode & 0o777).toBe(0o664);
      expect(ls()).toEqual(['shared.txt']);
    },
  );

  itOtherUser(
    'should skip in-place fallback for non-regular files and use atomic replace',
    async () => {
      // FIFO + ownership mismatch must NOT take the in-place fallback:
      // open(O_WRONLY|O_TRUNC) on a FIFO blocks forever waiting for a
      // reader. The atomic rename path replaces the FIFO with a regular
      // file, the only sane "write to this path" semantics for it.
      // 日本語: FIFO（名前付きパイプ）かつ所有者不一致の場合、その場書き込みへのフォールバックを使ってはならない:
      // FIFO に対する open(O_WRONLY|O_TRUNC) は読み手が現れるまで永遠にブロックする。アトミックな rename 経路は
      // FIFO を通常ファイルで置き換える。それがこのパスに対する唯一まともな「書き込み」の意味である。
      const { execSync } = await import('node:child_process');
      const fifoPath = tmp('pipe.fifo');
      execSync(`mkfifo "${fifoPath}"`);
      const realStat = fsSync.statSync(fifoPath);
      expect(realStat.isFIFO()).toBe(true);

      // The in-place fallback would hang here; Vitest's timeout catches it.
      // 日本語: その場書き込みのフォールバックならここでハングする。その場合は Vitest のタイムアウトで検出される。
      await asOtherUser(realStat.uid, () =>
        atomicWriteFile(fifoPath, 'content'),
      );

      // The atomic path replaced the FIFO with a regular file.
      // 日本語: アトミック経路が FIFO を通常ファイルで置き換えた。
      expect(fsSync.statSync(fifoPath).isFile()).toBe(true);
      expect(read(fifoPath)).toBe('content');
    },
  );

  itOtherUser(
    'should write via in-place fallback through a resolved symlink when ownership differs',
    async () => {
      // atomicWriteFile resolves the symlink via resolveSymlinkChain before
      // stat, so the in-place write targets the real file and the symlink
      // itself is preserved.
      // 日本語: atomicWriteFile は stat の前に resolveSymlinkChain でシンボリックリンクを解決するので、
      // その場書き込みの対象は実ファイルになり、シンボリックリンク自体は保たれる。
      const { real, link } = placeLink(
        'real.txt',
        'attacker-symlink.txt',
        'real-content',
      );
      const { uid, ino } = fsSync.statSync(real);

      await asOtherUser(uid, () => atomicWriteFile(link, 'updated'));

      expect(read(real)).toBe('updated');
      expect(fsSync.statSync(real).ino).toBe(ino);
      expect(fsSync.lstatSync(link).isSymbolicLink()).toBe(true);
    },
  );

  it.skipIf(
    typeof process.geteuid !== 'function' ||
      // The in-place write is refused only where permission bits bind: not
      // on Windows, nor for root with its DAC capabilities, which writes
      // the 0o444 file anyway.
      // 日本語: その場書き込みが拒否されるのはパーミッションビットが効く環境だけ: Windows ではなく、
      // DAC ケーパビリティを持つ root でもない（root は 0o444 のファイルにもそのまま書けてしまう）。
      !arePermissionBitsEnforced(),
  )(
    'should surface EACCES when in-place fallback hits an unwritable file',
    async () => {
      // Atomic rename used to silently replace files the caller cannot
      // write (rename only needs parent-dir write). The in-place fallback
      // respects the file's mode and surfaces EACCES: the right outcome
      // for "you don't own this, you shouldn't be replacing it".
      // 日本語: 以前のアトミックな rename は、呼び出し側が書き込めないファイルでも黙って置き換えていた
      // （rename に必要なのは親ディレクトリへの書き込み権限だけのため）。その場書き込みのフォールバックは
      // ファイルの mode を尊重して EACCES を表面化させる。「所有していないなら置き換えるべきではない」に対する正しい結果。
      const filePath = existing('readonly.txt', 'original', 0o444);
      const { uid } = fsSync.statSync(filePath);

      try {
        await asOtherUser(uid, () =>
          expect(atomicWriteFile(filePath, 'updated')).rejects.toThrow(
            /EACCES/,
          ),
        );
      } finally {
        // Restore mode so afterEach's rm can clean up.
        // 日本語: afterEach の rm で後片付けできるよう mode を元に戻す。
        await fs.chmod(filePath, 0o644);
      }

      // Original content untouched.
      // 日本語: 元の内容は変更されていない。
      expect(read(filePath)).toBe('original');
    },
  );
});

// 【補足】atomicWriteFileSync（同期版）でも非同期版と同じ契約が守られることを確認する。
// 同期版はプロセス終了直前のハンドラーなど、await できない場面から呼ばれる。
describe('atomicWriteFileSync', () => {
  useTmpDir('atomic-write-sync-test-');

  it('should write string content to a new file', () => {
    const filePath = tmp('test.txt');
    atomicWriteFileSync(filePath, 'hello sync');
    expect(read(filePath)).toBe('hello sync');
  });

  it('should write Buffer content to a new file', () => {
    const filePath = tmp('test.bin');
    const buf = Buffer.from([0xca, 0xfe, 0xba, 0xbe]);
    atomicWriteFileSync(filePath, buf);
    expect(fsSync.readFileSync(filePath)).toEqual(buf);
  });

  itPosix('should preserve existing file permissions', () => {
    const filePath = existing('test.txt', 'original', 0o600);
    atomicWriteFileSync(filePath, 'updated');
    expect(modeOf(filePath)).toBe(0o600);
    expect(read(filePath)).toBe('updated');
  });

  itPosix('should apply explicit mode option for new files', () => {
    const filePath = tmp('secret.txt');
    atomicWriteFileSync(filePath, 'secret', { mode: 0o600 });
    expect(modeOf(filePath)).toBe(0o600);
  });

  it('should not leave temp files on success', () => {
    atomicWriteFileSync(tmp('test.txt'), 'content');
    expect(ls()).toEqual(['test.txt']);
  });

  it('should clean up temp file when write fails', () => {
    const filePath = tmp('nonexistent', 'test.txt');
    expect(() => atomicWriteFileSync(filePath, 'data')).toThrow();
    expect(ls()).toEqual([]);
  });

  it('should overwrite existing file atomically', () => {
    const filePath = tmp('test.txt');
    atomicWriteFileSync(filePath, 'v1');
    atomicWriteFileSync(filePath, 'v2');
    expect(read(filePath)).toBe('v2');
  });

  it('should respect encoding option', () => {
    const filePath = tmp('test.txt');
    atomicWriteFileSync(filePath, 'café', { encoding: 'utf-8' });
    expect(read(filePath)).toBe('café');
  });

  it('should resolve symlinks and write to the real target', () => {
    const { real, link } = placeLink('real.txt', 'link.txt', 'original');
    atomicWriteFileSync(link, 'updated via symlink');
    expect(fsSync.readlinkSync(link)).toBe(real);
    expect(read(real)).toBe('updated via symlink');
  });

  it('should write through a broken symlink without replacing it', () => {
    const realFile = tmp('target.txt');
    const linkFile = tmp('broken-link.txt');
    fsSync.symlinkSync(realFile, linkFile);

    atomicWriteFileSync(linkFile, 'created via broken symlink');

    expect(fsSync.readlinkSync(linkFile)).toBe(realFile);
    expect(read(realFile)).toBe('created via broken symlink');
  });

  it('should resolve multi-level symlink chains', () => {
    const { real: realFile, link: linkA } = placeLink(
      'real.txt',
      'link-a.txt',
      'original',
    );
    const linkB = tmp('link-b.txt');
    fsSync.symlinkSync(linkA, linkB);

    atomicWriteFileSync(linkB, 'updated via chain');

    expect(fsSync.readlinkSync(linkB)).toBe(linkA);
    expect(fsSync.readlinkSync(linkA)).toBe(realFile);
    expect(read(realFile)).toBe('updated via chain');
  });

  it('should throw if parent directory does not exist', () => {
    const filePath = tmp('no', 'such', 'dir', 'file.txt');
    expect(() => atomicWriteFileSync(filePath, 'data')).toThrow();
  });
});

// 【補足】forceMode: 既存ファイルのパーミッションより mode オプションを優先させる指定。
// 例: 過去のバージョンが 0644 で作ってしまった認証情報ファイルを 0600 に締め直す用途。
describe('forceMode option', () => {
  useTmpDir('force-mode-test-');

  itPosix(
    'atomicWriteFile: forceMode tightens an over-permissive existing file',
    async () => {
      const filePath = existing('creds.json', 'old', 0o644); // legacy bad perms （過去の不適切なパーミッション）
      await atomicWriteFile(filePath, 'new', { mode: 0o600, forceMode: true });
      expect(modeOf(filePath)).toBe(0o600);
    },
  );

  itPosix(
    'atomicWriteFile: without forceMode, existing 0o644 is preserved',
    async () => {
      const filePath = existing('creds.json', 'old', 0o644);
      await atomicWriteFile(filePath, 'new', { mode: 0o600 });
      // Existing mode wins — documented default behavior.
      // 既存の mode が優先される（ドキュメント化された既定の挙動）。
      expect(modeOf(filePath)).toBe(0o644);
    },
  );

  itPosix(
    'atomicWriteFileSync: forceMode tightens an over-permissive existing file',
    () => {
      const filePath = existing('creds.json', 'old', 0o644);
      atomicWriteFileSync(filePath, 'new', { mode: 0o600, forceMode: true });
      expect(modeOf(filePath)).toBe(0o600);
    },
  );

  itPosix(
    'forceMode without mode preserves existing permissions (does not drop to umask)',
    async () => {
      const filePath = existing('file.txt', 'old', 0o600);

      // forceMode:true without mode is meaningless (nothing to force) — must
      // not silently downgrade to umask default. Regression: pre-fix this
      // dropped the file to 0o644 because forceMode skipped the stat.
      // 日本語: mode なしの forceMode:true は無意味（強制する値がない）。umask の既定値へ黙って格下げしてはならない。
      // 回帰テスト: 修正前は forceMode が stat を省いていたため、ファイルが 0o644 に落ちていた。
      await atomicWriteFile(filePath, 'new', { forceMode: true });

      expect(read(filePath)).toBe('new');
      expect(modeOf(filePath)).toBe(0o600);
    },
  );

  itPosix(
    'atomicWriteFileSync: forceMode without mode preserves existing permissions',
    () => {
      const filePath = existing('file.txt', 'old', 0o600);
      atomicWriteFileSync(filePath, 'new', { forceMode: true });
      expect(read(filePath)).toBe('new');
      expect(modeOf(filePath)).toBe(0o600);
    },
  );
});

// PR #4333 review fold-in: cover rename-retry + EXDEV-fallback paths the
// existing behavior tests can't exercise (vitest can't spy on ESM exports
// of node:fs). Uses the `_testFs` / `_renameImpl` seams added to the
// production helpers.
//
// 日本語
// PR #4333 のレビュー指摘の取り込み: 既存の挙動テストでは通せない rename リトライと EXDEV フォールバックの経路を
// カバーする（vitest は node:fs の ESM エクスポートをスパイできないため）。本番ヘルパーに追加された
// `_testFs` / `_renameImpl` の seam を使う。
// 【補足】`_testFs` は atomicWriteFile / atomicWriteFileSync の第 4 引数（{ rename, writeFile, open, chmod, ... }）、
// `_renameImpl` は renameWithRetry / renameWithRetrySync の第 5 引数（rename の実装）のこと。
// 【補足】renameWithRetry(src, dest, リトライ回数, 初期待ち時間ms, rename 実装)。EPERM / EACCES / EBUSY のような
// 一時的なエラー（Windows でウイルス対策ソフトがファイルを掴んでいる場合など）だけをリトライする。
describe('renameWithRetry (async, dependency-injected rename)', () => {
  useTmpDir('rename-retry-async-');

  it('retries on EPERM and eventually succeeds', async () => {
    const src = existing('src.txt', 'data');
    const dest = tmp('dest.txt');
    let attempts = 0;
    const mockRename = async (s: string, d: string) => {
      attempts++;
      if (attempts < 3) throw errno('EPERM');
      await fs.rename(s, d);
    };

    await renameWithRetry(src, dest, 3, 1, mockRename);
    expect(attempts).toBe(3);
    expect(fsSync.existsSync(dest)).toBe(true);
  });

  it('gives up after retries exhausted', async () => {
    const mockRename = vi.fn(failAsync('EPERM'));
    await expect(renameWithRetry('s', 'd', 2, 1, mockRename)).rejects.toThrow(
      /EPERM/,
    );
    expect(mockRename).toHaveBeenCalledTimes(3); // initial attempt + 2 retries （初回の試行 + 2 回のリトライ）
  });

  it('does not retry on non-retryable errors (ENOSPC)', async () => {
    const mockRename = vi.fn(failAsync('ENOSPC'));
    await expect(renameWithRetry('s', 'd', 3, 1, mockRename)).rejects.toThrow(
      /ENOSPC/,
    );
    expect(mockRename).toHaveBeenCalledTimes(1);
  });

  // The tests above cover retry count + error propagation but not the
  // backoff curve. A regression swapping `delayMs * 2 ** attempt` for
  // linear, constant, or (worst) regressive backoff, which intensifies under
  // Windows AV-scan stress, would pass every other test. Fake timers make
  // the assertion deterministic without burning real wall-clock time.
  //
  // 日本語
  // 上のテストはリトライ回数とエラーの伝播はカバーするが、バックオフの曲線はカバーしない。
  // `delayMs * 2 ** attempt` を線形・一定、あるいは（最悪の）だんだん短くなるバックオフに置き換える退行は、
  // Windows のウイルス対策スキャンの負荷下で状況を悪化させるが、他のどのテストも通ってしまう。
  // フェイクタイマーを使えば、実際の時間を消費せずに検証を決定的（deterministic）にできる。
  it('backs off exponentially: delayMs, 2*delayMs, 4*delayMs, ...', async () => {
    vi.useFakeTimers();
    try {
      const gaps: number[] = [];
      let lastInvocation = Date.now();
      const mockRename = async () => {
        const now = Date.now();
        gaps.push(now - lastInvocation);
        lastInvocation = now;
        throw errno('EPERM');
      };

      const promise = renameWithRetry('s', 'd', 3, 50, mockRename);
      // Catch eventual rejection so unhandled-rejection doesn't fire.
      // 日本語: 最終的な reject を捕捉しておき、unhandled-rejection（未処理の Promise 拒否）が発生しないようにする。
      promise.catch(() => {});

      // 4 invocations total (initial + 3 retries); the gaps after the
      // first should be [50, 100, 200].
      // 日本語: 呼び出しは合計 4 回（初回 + 3 回のリトライ）。初回以降の間隔は [50, 100, 200] になるはず。
      // 【補足】advanceTimersByTimeAsync は時間を進めつつ、その間に解決される Promise の処理も実行させる。
      await vi.advanceTimersByTimeAsync(50);
      await vi.advanceTimersByTimeAsync(100);
      await vi.advanceTimersByTimeAsync(200);

      await expect(promise).rejects.toThrow(/EPERM/);
      // gaps[0] is the first invocation's offset from the timer start
      // (effectively 0). gaps[1..] are the post-retry waits.
      // 日本語: gaps[0] は初回呼び出しのタイマー開始からのずれ（実質 0）。gaps[1..] がリトライ前の待ち時間。
      expect(gaps.slice(1)).toEqual([50, 100, 200]);
    } finally {
      vi.useRealTimers();
    }
  });
});

// 【補足】同期版の renameWithRetrySync。待機は Atomics.wait によるスレッド停止で行う。
describe('renameWithRetrySync (dependency-injected rename)', () => {
  useTmpDir('rename-retry-sync-');

  it('retries on EACCES and succeeds', () => {
    const src = existing('src.txt', 'data');
    const dest = tmp('dest.txt');
    let attempts = 0;
    const mockRename = (s: string, d: string) => {
      attempts++;
      if (attempts < 3) throw errno('EACCES');
      fsSync.renameSync(s, d);
    };

    renameWithRetrySync(src, dest, 3, 1, mockRename);
    expect(attempts).toBe(3);
    expect(fsSync.existsSync(dest)).toBe(true);
  });

  it('gives up after retries exhausted', () => {
    const mockRename = vi.fn(failSync('EPERM'));
    expect(() => renameWithRetrySync('s', 'd', 2, 1, mockRename)).toThrow(
      /EPERM/,
    );
    expect(mockRename).toHaveBeenCalledTimes(3);
  });

  it('does not retry on non-retryable errors (EINVAL)', () => {
    const mockRename = vi.fn(failSync('EINVAL'));
    expect(() => renameWithRetrySync('s', 'd', 3, 1, mockRename)).toThrow(
      /EINVAL/,
    );
    expect(mockRename).toHaveBeenCalledTimes(1);
  });
});

// 【補足】EXDEV（別ファイルシステム間の rename 不可）のときは直接書き込みへフォールバックし、
// それ以外の rename 失敗はフォールバックせずにエラーを投げること、いずれの場合も一時ファイルを残さないことを検証。
// 例: /tmp が tmpfs で対象がディスク上にある場合など。
describe('EXDEV fallback (async + sync)', () => {
  useTmpDir('exdev-fallback-');

  it('atomicWriteFile: falls back to direct write on EXDEV, cleans up tmp', async () => {
    const filePath = tmp('exdev.txt');
    await atomicWriteFile(filePath, 'fallback-payload', undefined, {
      rename: failAsync('EXDEV'),
    });

    expect(read(filePath)).toBe('fallback-payload');
    // No tmp residue （一時ファイルが残っていない）
    expect(ls()).toEqual(['exdev.txt']);
  });

  it('atomicWriteFileSync: falls back to direct write on EXDEV, cleans up tmp', () => {
    const filePath = tmp('exdev-sync.txt');
    atomicWriteFileSync(filePath, 'sync-fallback-payload', undefined, {
      rename: failSync('EXDEV'),
    });

    expect(read(filePath)).toBe('sync-fallback-payload');
    expect(ls()).toEqual(['exdev-sync.txt']);
  });

  it('atomicWriteFile: non-EXDEV rename failure propagates (no fallback)', async () => {
    const filePath = tmp('eio.txt');
    await expect(
      atomicWriteFile(filePath, 'data', undefined, {
        rename: failAsync('EIO'),
      }),
    ).rejects.toThrow(/atomicWriteFile\(.*eio\.txt.*\):.*EIO/);
    // Tmp cleaned up even though rename failed
    // 日本語: rename が失敗しても一時ファイルは片付けられている。
    // 【補足】エラーメッセージの先頭に `atomicWriteFile("<パス>"): ` が付くこと（どのファイルで失敗したか分かるように）も確認している。
    expect(ls()).toEqual([]);
  });

  it('atomicWriteFileSync: non-EXDEV rename failure propagates and cleans up tmp', () => {
    // Mirror of the async EIO test (review fold-in): the sync variant had
    // the same `unlinkSync + re-throw` path but no test exercising it (the
    // "should clean up temp file when write fails" test only covers a
    // writeFileSync failure before rename).
    // 日本語: 非同期版の EIO テストの同期版（レビュー指摘の取り込み）。同期版にも同じ `unlinkSync + 再 throw` の経路が
    // あったのに、それを通すテストがなかった（"should clean up temp file when write fails" テストは
    // rename より前の writeFileSync の失敗しかカバーしない）。
    const filePath = tmp('eio-sync.txt');
    expect(() =>
      atomicWriteFileSync(filePath, 'data', undefined, {
        rename: failSync('EIO'),
      }),
    ).toThrow(/atomicWriteFileSync\(.*eio-sync\.txt.*\):.*EIO/);
    expect(ls()).toEqual([]);
  });

  it('atomicWriteFile: annotates errors whose message contains the target path (startsWith guard, not includes)', async () => {
    // Guards the documented idempotency-guard bug: it once used
    // `message.includes(targetPath)`, but real syscall errors embed the *tmp*
    // path (containing the target as a substring), so annotation was
    // silently skipped on every real failure. This rename error embeds such
    // a path; the correct `startsWith` guard still annotates it, and
    // reverting to `includes` would skip annotation and fail this test.
    // 日本語: ドキュメント化された「冪等性ガード」のバグを防ぐ。以前は `message.includes(targetPath)` を使っていたが、
    // 実際のシステムコールのエラーには「一時ファイル」のパス（対象パスを部分文字列として含む）が埋め込まれるため、
    // 本物の失敗ではいつも注釈付けが黙って省略されていた。この rename エラーはそのようなパスを含む。
    // 正しい `startsWith` ガードなら注釈が付き、`includes` に戻すと注釈が省略されてこのテストが失敗する。
    const filePath = tmp('pathinmsg.txt');
    const rename = failAsync(
      'EIO',
      `EIO: i/o error, rename '${filePath}.abc123.tmp'`,
    );

    await expect(
      atomicWriteFile(filePath, 'data', undefined, { rename }),
    ).rejects.toThrow(/^atomicWriteFile\(/);
  });

  // PR #4333 review fold-in: the EXDEV-then-fallback-write-fails path is
  // the only place fnName='atomicWriteFileSync' is exercised, so without
  // these tests a regression that dropped or misapplied the annotation
  // would go undetected on sync.
  //
  // 日本語
  // PR #4333 のレビュー指摘の取り込み: 「EXDEV の後にフォールバックの書き込みが失敗する」経路は
  // fnName='atomicWriteFileSync' が通る唯一の場所なので、これらのテストがなければ、同期版で注釈が
  // 抜け落ちたり誤って付けられたりする退行が検出されない。
  it('atomicWriteFile: EXDEV fallback write failure is annotated with target + fn name', async () => {
    const filePath = tmp('exdev-write-fail.txt');
    // Selective failure: the first call (the tmp-file write) succeeds so the
    // EXDEV branch is actually reached; the second (the direct write inside
    // the EXDEV fallback) fails. Otherwise the tmp-file write would fail
    // FIRST with ENOSPC, skipping the EXDEV branch and leaving the inner
    // annotateWriteError call untested dead code.
    // 日本語: 選択的に失敗させる: 1 回目の呼び出し（一時ファイルの書き込み）は成功させ、EXDEV 分岐に実際に到達させる。
    // 2 回目（EXDEV フォールバック内での直接書き込み）を失敗させる。そうしないと一時ファイルの書き込みが先に
    // ENOSPC で失敗して EXDEV 分岐を飛ばしてしまい、内側の annotateWriteError 呼び出しがテストされない死んだコードになる。
    let writeCalls = 0;
    const failingWrite = async (
      p: string,
      d: string | Buffer | NodeJS.ArrayBufferView,
      opts: unknown,
    ) => {
      writeCalls++;
      if (writeCalls === 1) {
        // Actually write the tmp file so subsequent cleanup works.
        // 日本語: 後続の片付けが動くよう、一時ファイルは実際に書き込んでおく。
        await fs.writeFile(
          p,
          d as Buffer,
          opts as Parameters<typeof fs.writeFile>[2],
        );
        return;
      }
      throw errno(
        'ENOSPC',
        `ENOSPC: no space left on device, open '${filePath}'`,
      );
    };

    let caught: unknown;
    try {
      await atomicWriteFile(filePath, 'data', undefined, {
        rename: failAsync('EXDEV'),
        writeFile: failingWrite as unknown as typeof fs.writeFile,
      });
    } catch (err) {
      caught = err;
    }
    expect((caught as NodeJS.ErrnoException)?.code).toBe('ENOSPC');
    expect((caught as Error).message).toMatch(
      /atomicWriteFile\(.*exdev-write-fail\.txt.*\):.*ENOSPC/,
    );
  });

  it('atomicWriteFileSync: EXDEV fallback write failure is annotated with sync fn name', () => {
    const filePath = tmp('exdev-sync-write-fail.txt');
    // Same selective-failure pattern as the async test: the first call (tmp
    // write) succeeds so the EXDEV branch is genuinely reached; the second
    // (fallback write) throws.
    // 日本語: 非同期版テストと同じ選択的失敗のパターン: 1 回目の呼び出し（一時ファイルの書き込み）は成功させて
    // EXDEV 分岐に確実に到達させ、2 回目（フォールバックの書き込み）で例外を投げる。
    let writeCalls = 0;
    const failingWrite = (
      p: string,
      d: string | NodeJS.ArrayBufferView,
      opts: unknown,
    ) => {
      writeCalls++;
      if (writeCalls === 1) {
        fsSync.writeFileSync(
          p,
          d,
          opts as Parameters<typeof fsSync.writeFileSync>[2],
        );
        return;
      }
      throw errno(
        'ENOSPC',
        `ENOSPC: no space left on device, open '${filePath}'`,
      );
    };

    let caught: unknown;
    try {
      atomicWriteFileSync(filePath, 'data', undefined, {
        rename: failSync('EXDEV'),
        writeFile: failingWrite as unknown as typeof fsSync.writeFileSync,
      });
    } catch (err) {
      caught = err;
    }
    expect((caught as NodeJS.ErrnoException)?.code).toBe('ENOSPC');
    expect((caught as Error).message).toMatch(
      /atomicWriteFileSync\(.*exdev-sync-write-fail\.txt.*\):.*ENOSPC/,
    );
  });
});

// PR #4333 review fold-in: noFollow is a security-critical option used
// by all credential write sites — these tests verify the actual
// symlink-skipping behavior (happy path AND EXDEV fallback path),
// not just that the option is passed through to a mock.
//
// 日本語
// PR #4333 のレビュー指摘の取り込み: noFollow はすべての認証情報の書き込み箇所で使われる、セキュリティ上
// 重要なオプションである。これらのテストは、オプションがモックへ渡されることだけでなく、シンボリックリンクを
// たどらない実際の挙動（正常経路と EXDEV フォールバック経路の両方）を検証する。
// 【補足】想定する攻撃: 攻撃者が認証情報ファイルの位置に別ファイルへのシンボリックリンクを置いておくと、
// リンクをたどる書き込みではトークンが攻撃者の指定した場所へ書かれてしまう。noFollow はリンク自体を置き換えて防ぐ。
describe('noFollow option — symlink protection', () => {
  useTmpDir('no-follow-test-');

  it('atomicWriteFile: noFollow replaces a pre-placed symlink instead of writing through it', async () => {
    const { real, link } = placeLink('real.txt', 'link.txt', 'ORIGINAL');
    await atomicWriteFile(link, 'NEW', { noFollow: true });
    // link is now a regular file; the real file was NOT followed through to.
    // 日本語: link は通常ファイルになり、実ファイルへはたどられていない。
    expectLinkReplaced(link, real);
  });

  itOtherUser(
    'atomicWriteFile: noFollow still replaces a symlink when ownership differs',
    async () => {
      const { real, link } = placeLink(
        'owned-by-another-user.txt',
        'record.json',
        'ORIGINAL',
      );
      const { uid } = fsSync.statSync(real);

      await asOtherUser(uid, () =>
        atomicWriteFile(link, 'NEW', { noFollow: true, mode: 0o600 }),
      );

      expectLinkReplaced(link, real);
    },
  );

  it('atomicWriteFileSync: noFollow replaces a pre-placed symlink instead of writing through it', () => {
    const { real, link } = placeLink('real.txt', 'link.txt', 'ORIGINAL');
    atomicWriteFileSync(link, 'NEW', { noFollow: true });
    expectLinkReplaced(link, real);
  });

  it('atomicWriteFile: noFollow EXDEV fallback also refuses to follow symlinks', async () => {
    const { real, link } = placeLink('real.txt', 'link.txt', 'ORIGINAL');
    // EXDEV on rename exercises the noFollow-aware fallback (the security
    // regression Codex caught): the real file MUST stay untouched, as
    // pre-fix the attacker's symlink redirected credentials there.
    // 日本語: rename の EXDEV で、noFollow を考慮したフォールバックを通す（Codex が見つけたセキュリティ上の退行）。
    // 実ファイルは絶対に変更されてはならない。修正前は、攻撃者のシンボリックリンクが認証情報をそこへ書き込ませていた。
    await writeExdev(link, { noFollow: true });
    expectLinkReplaced(link, real);
  });

  // 【補足】assertCanCommit（コミット直前の拒否フック）は、対象を unlink する「前」にだけ確認されること。
  // unlink の後で書き込みを中止すると、古いファイルも新しいファイルもない状態（データ消失）になるため、
  // unlink 後に canCommit が false になっても置き換えを最後まで完了させる（open が 1 回呼ばれ、内容が 'NEW'）。
  it('atomicWriteFile: noFollow EXDEV completes the replacement after unlink', async () => {
    const target = existing('generation-closed.txt', 'ORIGINAL');
    let canCommit = true;
    const unlink = async (p: Parameters<typeof fs.unlink>[0]) => {
      await fs.unlink(p);
      if (p === target) canCommit = false;
    };
    const openSpy = vi.fn(fs.open);

    await writeExdev(
      target,
      {
        noFollow: true,
        assertCanCommit: () => {
          if (!canCommit) throw new Error('generation closed');
        },
      },
      { unlink, open: openSpy },
    );

    expect(openSpy).toHaveBeenCalledTimes(1);
    expect(read(target)).toBe('NEW');
  });

  it('atomicWriteFileSync: noFollow EXDEV fallback also refuses to follow symlinks', () => {
    const { real, link } = placeLink('real.txt', 'link.txt', 'ORIGINAL');
    writeExdevSync(link, { noFollow: true });
    expectLinkReplaced(link, real);
  });

  // Earlier noFollow EXDEV tests pre-place a symlink, so the fallback's
  // `unlink(targetPath)` always succeeds. These exercise the ENOENT-swallow
  // branch: first writes (initial credential provisioning on a cross-device
  // mount). Mode assertions are Linux/macOS only: Windows NTFS reports
  // 0o666 for any non-read-only file regardless of chmod.
  //
  // They also spy on path-based chmod to verify the *mechanism*, not just
  // the outcome. Under a typical umask 0o022, `open(O_EXCL, 0o600)` already
  // creates the file at 0o600, so a regression swapping `fd.chmod()` back
  // to a path-based `tryChmod(targetPath)` (the pre-fix TOCTOU-vulnerable
  // form) would keep the mode assertion passing. Asserting path-based chmod
  // never ran against `targetPath` catches that regression directly.
  //
  // 日本語
  // これまでの noFollow EXDEV テストはシンボリックリンクを事前に置いているので、フォールバック中の
  // `unlink(targetPath)` は常に成功する。以下のテストは ENOENT を握りつぶす分岐を通す: 初回の書き込み
  // （別デバイスのマウント上で認証情報を初めて用意するケース）。mode の検証は Linux/macOS のみ:
  // Windows の NTFS は chmod に関係なく、読み取り専用でないファイルには常に 0o666 を報告する。
  //
  // また、結果だけでなく「仕組み」を検証するため、パス指定の chmod をスパイする。一般的な umask 0o022 では
  // `open(O_EXCL, 0o600)` の時点で既に 0o600 で作られるので、`fd.chmod()` をパス指定の
  // `tryChmod(targetPath)`（修正前の TOCTOU 脆弱性のある形）に戻す退行があっても、mode の検証は通ってしまう。
  // パス指定の chmod が `targetPath` に対して一度も実行されていないことを検証すれば、その退行を直接検出できる。
  // 【補足】TOCTOU（Time-Of-Check to Time-Of-Use）: 確認してから使うまでの隙にファイルを差し替えられる競合状態。
  // 開いたファイル記述子（fd）に対する fchmod なら、パスが後から差し替えられても影響を受けない。
  itPosix(
    'atomicWriteFile: noFollow EXDEV fallback creates a new file when target does not exist',
    async () => {
      const target = tmp('never-created.txt');
      const chmodSpy = vi.fn(fs.chmod);

      await writeExdev(target, NO_FOLLOW_600, { chmod: chmodSpy });

      expect(fsSync.lstatSync(target).isSymbolicLink()).toBe(false);
      expect(read(target)).toBe('NEW');
      expect(modeOf(target)).toBe(0o600);
      // Path-based chmod may run on the tmp file (pre-rename) but never on
      // the credential target, which is exclusively for the open-fd fchmod.
      // 日本語: パス指定の chmod は一時ファイルに対して（rename 前に）実行されることはあっても、
      // 認証情報の対象ファイルには決して実行されない。対象ファイルは開いた fd に対する fchmod 専用である。
      const targetCalls = chmodSpy.mock.calls.filter(([p]) => p === target);
      expect(targetCalls).toEqual([]);
    },
  );

  itPosix(
    'atomicWriteFileSync: noFollow EXDEV fallback creates a new file when target does not exist',
    () => {
      const target = tmp('never-created-sync.txt');
      const chmodSpy = vi.fn(fsSync.chmodSync);

      writeExdevSync(target, NO_FOLLOW_600, { chmod: chmodSpy });

      expect(fsSync.lstatSync(target).isSymbolicLink()).toBe(false);
      expect(read(target)).toBe('NEW');
      expect(modeOf(target)).toBe(0o600);
      const targetCalls = chmodSpy.mock.calls.filter(([p]) => p === target);
      expect(targetCalls).toEqual([]);
    },
  );

  // The narrowed fchmod catch (round-8 fix) swallows ENOSYS/ENOTSUP
  // (FAT/exFAT, the typical removable-storage credential mount) but
  // propagates every other error. Without injection neither side of the
  // branch runs, so a one-line revert of the narrowing would pass every
  // test, and the orphan-cleanup-on-fchmod-failure path has no coverage.
  // Both ENOSYS (Linux FAT) and ENOTSUP (macOS exFAT) must be swallowed:
  // dropping either would leave a credential file at the umask-masked
  // open() mode on one of the two common removable-media filesystems.
  //
  // 日本語
  // 範囲を絞った fchmod の catch（round-8 の修正）は ENOSYS/ENOTSUP（FAT/exFAT。認証情報を置くリムーバブル
  // ストレージの典型）だけを握りつぶし、それ以外のエラーはすべて伝播させる。注入しなければ分岐のどちら側も
  // 実行されないので、絞り込みを 1 行戻す退行がすべてのテストを通ってしまい、fchmod 失敗時の孤児ファイル片付け経路も
  // カバーされない。ENOSYS（Linux の FAT）と ENOTSUP（macOS の exFAT）の両方を握りつぶす必要がある:
  // どちらかを外すと、よくある 2 つのリムーバブルメディアのファイルシステムの一方で、認証情報ファイルが
  // umask で削られた open() 時の mode のまま残ってしまう。
  it.each(['ENOSYS', 'ENOTSUP'] as const)(
    'atomicWriteFile: noFollow EXDEV swallows fchmod %s (FAT/exFAT)',
    async (chmodCode) => {
      const target = tmp(`fat-target-${chmodCode}.txt`);
      await writeExdev(target, NO_FOLLOW_600, { fchmod: failAsync(chmodCode) });
      expect(read(target)).toBe('NEW');
    },
  );

  it('atomicWriteFile: noFollow EXDEV propagates fchmod EPERM and removes the orphan', async () => {
    const target = tmp('eperm-target.txt');

    await expect(
      writeExdev(target, NO_FOLLOW_600, { fchmod: failAsync('EPERM') }),
    ).rejects.toThrow(/EPERM/);

    // The O_EXCL-created file MUST be removed so the next retry doesn't
    // deadlock: the credential-refresh-loop bug round-8 review surfaced.
    // 日本語: O_EXCL で作られたファイルは必ず削除しなければならない。そうしないと次のリトライが
    // （ファイルが既に存在するため O_EXCL で失敗し続けて）行き詰まる。round-8 のレビューで見つかった
    // 認証情報リフレッシュのループのバグ。
    expect(fsSync.existsSync(target)).toBe(false);
  });

  it.each(['ENOSYS', 'ENOTSUP'] as const)(
    'atomicWriteFileSync: noFollow EXDEV swallows fchmod %s (FAT/exFAT)',
    (chmodCode) => {
      const target = tmp(`fat-target-sync-${chmodCode}.txt`);
      writeExdevSync(target, NO_FOLLOW_600, { fchmod: failSync(chmodCode) });
      expect(read(target)).toBe('NEW');
    },
  );

  it('atomicWriteFileSync: noFollow EXDEV propagates fchmod EPERM and removes the orphan', () => {
    const target = tmp('eperm-target-sync.txt');

    expect(() =>
      writeExdevSync(target, NO_FOLLOW_600, { fchmod: failSync('EPERM') }),
    ).toThrow(/EPERM/);

    expect(fsSync.existsSync(target)).toBe(false);
  });

  // The pre-open unlink at `targetPath` swallows ENOENT (first write) but
  // propagates anything else. Without injection no test exercises the
  // propagation path, and a regression to a blanket catch would let a real
  // error (EACCES on the parent directory, EROFS on a remount) hide behind
  // the subsequent EEXIST from O_EXCL.
  //
  // 日本語
  // `targetPath` に対する open 前の unlink は ENOENT（初回書き込み）を握りつぶすが、それ以外は伝播させる。
  // 注入しなければ伝播経路を通すテストがなく、何でも握りつぶす catch に退行すると、本物のエラー
  // （親ディレクトリでの EACCES、再マウント時の EROFS）が後続の O_EXCL による EEXIST の陰に隠れてしまう。
  it('atomicWriteFile: noFollow EXDEV pre-open unlink propagates non-ENOENT errors', async () => {
    const target = tmp('eacces-target.txt');
    // Only the pre-open unlink at targetPath fails; tmp-file cleanup goes
    // through `fs.unlink` directly (not the seam).
    // 日本語: 失敗させるのは targetPath に対する open 前の unlink だけ。一時ファイルの片付けは
    // seam を通さず `fs.unlink` を直接使う。
    const unlink = async (p: fsSync.PathLike) => {
      if (p === target) throw errno('EACCES');
    };

    await expect(
      writeExdev(target, NO_FOLLOW_600, { unlink: unlink as typeof fs.unlink }),
    ).rejects.toThrow(/EACCES/);
  });

  it('atomicWriteFileSync: noFollow EXDEV pre-open unlink propagates non-ENOENT errors', () => {
    const target = tmp('eacces-target-sync.txt');
    const unlink = (p: fsSync.PathLike) => {
      if (p === target) throw errno('EACCES');
    };

    expect(() =>
      writeExdevSync(target, NO_FOLLOW_600, {
        unlink: unlink as typeof fsSync.unlinkSync,
      }),
    ).toThrow(/EACCES/);
  });

  // Symlink-resolution failures (EACCES on an intermediate dir, ELOOP) must
  // share the `atomicWriteFile("path"): ...` annotation prefix so logs
  // name the logical filePath, not an internal intermediate component.
  //
  // 日本語
  // シンボリックリンク解決の失敗（途中のディレクトリでの EACCES、ELOOP）も、同じ `atomicWriteFile("path"): ...`
  // という注釈の接頭辞を付けなければならない。そうすればログには内部の途中要素ではなく、論理的な filePath が出る。
  // 【補足】ここでは loop-a → loop-b → loop-a という循環リンクを作り、ELOOP（リンクのたどりすぎ）を起こしている。
  itPosix(
    'atomicWriteFile: annotates resolveSymlinkChain ELOOP failures with the logical filePath',
    async () => {
      const linkA = tmp('loop-a');
      const linkB = tmp('loop-b');
      fsSync.symlinkSync(linkB, linkA);
      fsSync.symlinkSync(linkA, linkB);

      await expect(atomicWriteFile(linkA, 'X')).rejects.toThrow(
        new RegExp(`atomicWriteFile\\(.*${path.basename(linkA)}.*\\):`),
      );
    },
  );

  itPosix(
    'atomicWriteFileSync: annotates resolveSymlinkChainSync ELOOP failures with the logical filePath',
    () => {
      const linkA = tmp('loop-a-sync');
      const linkB = tmp('loop-b-sync');
      fsSync.symlinkSync(linkB, linkA);
      fsSync.symlinkSync(linkA, linkB);

      expect(() => atomicWriteFileSync(linkA, 'X')).toThrow(
        new RegExp(`atomicWriteFileSync\\(.*${path.basename(linkA)}.*\\):`),
      );
    },
  );

  // Round-13 narrowed the path-level tryChmod / tryChmodSync catch to
  // ENOSYS/ENOTSUP only (the shape of the round-8 fd-level fchmod
  // narrowing), but unlike fchmod the tryChmod path had no direct coverage:
  // the EXDEV tests pass `options: undefined`, so `desiredMode === undefined`
  // short-circuits before chmod. Inject `_testFs.chmod` and exercise both
  // sides of the narrowed catch.
  //
  // 日本語
  // Round-13 で、パス単位の tryChmod / tryChmodSync の catch を ENOSYS/ENOTSUP だけに絞った（round-8 の
  // fd 単位の fchmod の絞り込みと同じ形）。しかし fchmod と違い、tryChmod の経路には直接のカバレッジがなかった:
  // EXDEV のテストは `options: undefined` を渡すので、chmod の前に `desiredMode === undefined` で打ち切られる。
  // `_testFs.chmod` を注入して、絞り込んだ catch の両側を通す。
  it.each(['ENOSYS', 'ENOTSUP'] as const)(
    'atomicWriteFile: tryChmod swallows %s (FAT/exFAT — non-noFollow EXDEV path)',
    async (chmodCode) => {
      const target = tmp(`trychmod-${chmodCode}.txt`);
      await writeExdev(
        target,
        { mode: 0o600 },
        { chmod: failAsync(chmodCode) },
      );
      expect(read(target)).toBe('NEW');
    },
  );

  it('atomicWriteFile: tryChmod propagates EPERM (non-noFollow EXDEV path)', async () => {
    const target = tmp('trychmod-eperm.txt');
    await expect(
      writeExdev(target, { mode: 0o600 }, { chmod: failAsync('EPERM') }),
    ).rejects.toThrow(/EPERM/);
  });

  it.each(['ENOSYS', 'ENOTSUP'] as const)(
    'atomicWriteFileSync: tryChmodSync swallows %s (FAT/exFAT — non-noFollow EXDEV path)',
    (chmodCode) => {
      const target = tmp(`trychmod-sync-${chmodCode}.txt`);
      writeExdevSync(target, { mode: 0o600 }, { chmod: failSync(chmodCode) });
      expect(read(target)).toBe('NEW');
    },
  );

  it('atomicWriteFileSync: tryChmodSync propagates EPERM (non-noFollow EXDEV path)', () => {
    const target = tmp('trychmod-sync-eperm.txt');
    expect(() =>
      writeExdevSync(target, { mode: 0o600 }, { chmod: failSync('EPERM') }),
    ).toThrow(/EPERM/);
  });

  // Round-13's orphan-cleanup unlink (after a failed write/sync/fchmod on the
  // noFollow EXDEV path) used raw `fs.unlink` / `fsSync.unlinkSync` instead
  // of the injected `unlinkImpl` seam every other fs op flows through. These
  // inject a spy on unlinkImpl and assert it's invoked with targetPath on
  // the failure path, guarding against a refactor silently bypassing it.
  //
  // 日本語
  // Round-13 の孤児ファイル片付けの unlink（noFollow EXDEV 経路で write/sync/fchmod が失敗した後）は、
  // 他のすべての fs 操作が通る注入済みの `unlinkImpl` seam ではなく、生の `fs.unlink` / `fsSync.unlinkSync` を
  // 使っていた。これらのテストは unlinkImpl にスパイを注入し、失敗経路で targetPath を引数に呼ばれることを検証して、
  // リファクタリングで黙って seam を迂回してしまうことを防ぐ。
  it('atomicWriteFile: orphan cleanup on fchmod failure goes through unlinkImpl', async () => {
    const target = tmp('orphan-via-seam.txt');
    const unlinkSpy = vi.fn(fs.unlink);

    await expect(
      writeExdev(target, NO_FOLLOW_600, {
        fchmod: failAsync('EPERM'),
        unlink: unlinkSpy as typeof fs.unlink,
      }),
    ).rejects.toThrow(/EPERM/);

    const orphanCleanupCalls = unlinkSpy.mock.calls.filter(
      ([p]) => p === target,
    );
    // Pre-open unlink + post-failure orphan cleanup: target appears twice.
    // 日本語: open 前の unlink + 失敗後の孤児ファイル片付け: target が 2 回現れる。
    expect(orphanCleanupCalls.length).toBeGreaterThanOrEqual(2);
    expect(fsSync.existsSync(target)).toBe(false);
  });

  it('atomicWriteFileSync: orphan cleanup on fchmod failure goes through unlinkImpl', () => {
    const target = tmp('orphan-via-seam-sync.txt');
    const unlinkSpy = vi.fn(fsSync.unlinkSync);

    expect(() =>
      writeExdevSync(target, NO_FOLLOW_600, {
        fchmod: failSync('EPERM'),
        unlink: unlinkSpy as typeof fsSync.unlinkSync,
      }),
    ).toThrow(/EPERM/);

    const orphanCleanupCalls = unlinkSpy.mock.calls.filter(
      ([p]) => p === target,
    );
    expect(orphanCleanupCalls.length).toBeGreaterThanOrEqual(2);
    expect(fsSync.existsSync(target)).toBe(false);
  });

  // PR #4333 review fold-in: the noFollow EXDEV fallback must open the target
  // with O_EXCL so a symlink racing back between the pre-open unlink and the
  // open cannot redirect the credential write (the TOCTOU the noFollow
  // branch defends against). open/openSync goes through the `_testFs` seam
  // so these tests assert the no-clobber flag *directly*: dropping O_EXCL
  // reopens the symlink-follow hole yet leaves every behavioral test green
  // (their static symlink never races the unlink-then-open window), and the
  // earlier tests only inject an EEXIST-style error.
  //
  // 日本語
  // PR #4333 のレビュー指摘の取り込み: noFollow の EXDEV フォールバックは対象を O_EXCL で開かなければならない。
  // そうすれば、open 前の unlink と open の間にシンボリックリンクが再び作られても、認証情報の書き込みを
  // リダイレクトできない（noFollow 分岐が防いでいる TOCTOU）。open/openSync は `_testFs` seam を通るので、
  // これらのテストは上書きしない（no-clobber）フラグを「直接」検証する: O_EXCL を外すとシンボリックリンクを
  // たどる穴が再び開くのに、挙動ベースのテストはすべて通ってしまう（それらの静的なシンボリックリンクは
  // unlink から open までの隙間で競合しない）。また、それ以前のテストは EEXIST 風のエラーを注入するだけである。
  it('atomicWriteFile: noFollow EXDEV opens the target with O_EXCL (no-clobber create)', async () => {
    const target = tmp('oexcl-async.txt');
    const openSpy = vi.fn(fs.open);

    await writeExdev(target, { noFollow: true }, { open: openSpy });

    expect(openSpy).toHaveBeenCalledTimes(1);
    const flags = openSpy.mock.calls[0][1] as number;
    // The load-bearing assertion: O_EXCL must be set (no-clobber create).
    // 日本語: 要となる検証: O_EXCL が設定されていること（上書きせずに新規作成）。
    // 【補足】flags はビットフラグの組み合わせなので、& で特定のビットが立っているかを調べている。
    expect(flags & fsSync.constants.O_EXCL).toBe(fsSync.constants.O_EXCL);
    expect(flags & fsSync.constants.O_CREAT).toBe(fsSync.constants.O_CREAT);
    // Sanity: the write genuinely went through the seam-routed open.
    // 日本語: 念のための確認: 書き込みは本当に seam 経由の open を通っている。
    expect(read(target)).toBe('NEW');
  });

  it('atomicWriteFileSync: noFollow EXDEV opens the target with O_EXCL (no-clobber create)', () => {
    const target = tmp('oexcl-sync.txt');
    const openSpy = vi.fn(fsSync.openSync);

    writeExdevSync(target, { noFollow: true }, { open: openSpy });

    expect(openSpy).toHaveBeenCalledTimes(1);
    const flags = openSpy.mock.calls[0][1] as number;
    expect(flags & fsSync.constants.O_EXCL).toBe(fsSync.constants.O_EXCL);
    expect(flags & fsSync.constants.O_CREAT).toBe(fsSync.constants.O_CREAT);
    expect(read(target)).toBe('NEW');
  });
});
