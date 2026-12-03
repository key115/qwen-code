/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it } from 'vitest';
import JSZip from 'jszip';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  assertContainedSymlinks,
  extractArchiveSafely,
} from './archiveUtils.js';

// 【補足】このファイルの役割: archiveUtils.ts の安全な ZIP 展開（extractArchiveSafely）と
// シンボリックリンク封じ込め検査（assertContainedSymlinks）の単体テスト。
// 主な呼び出し元は packages/harness/core/src/plugins/management/pluginZipUtils.ts（プラグイン ZIP のインストール）。
// 外部から入手した ZIP は信頼できないため、次のような攻撃を展開前・展開中に防ぐ必要がある:
//   - Zip Slip: "../outside.txt" のようなエントリ名で展開先の外へ書き込む
//   - ZIP 爆弾: 展開後サイズやエントリ数が極端に大きい
//   - シンボリックリンク経由の脱出: リンクを先に作り、後続エントリでリンク先（外部）に書き込む
// 各テストは攻撃用 ZIP を組み立て、「例外になること」と「展開先の外のファイルが無傷であること」
// （多くは展開先ディレクトリ自体が作られていないこと = 展開前に拒否）を確認する。
// it.skipIf(win32) は、Windows ではシンボリックリンク作成に権限が要るため POSIX 環境でのみ実行する指定。

// 【補足】afterEach で削除する一時ディレクトリの一覧。

const cleanupDirs: string[] = [];

// 【補足】テスト用 ZIP を一時ディレクトリに作るヘルパー。files は「エントリ名 → 内容」の対応で、
// 値が文字列なら通常ファイル、オブジェクトなら symlink / mode / createFolders を指定できる。
// ZIP ではシンボリックリンクを「UNIX パーミッションの種別ビットが 0o120000 のエントリ（中身 = リンク先パス）」
// として表すため、unixPermissions に 0o120777 を設定している（通常ファイルは 0o100644）。
// createFolders: false にすると親ディレクトリのエントリを自動生成せず、エントリ順を細かく制御できる。
// 戻り値の destDir（展開先）はまだ作成されていない。
async function makeArchive(
  files: Record<
    string,
    | {
        content: string;
        symlink?: boolean;
        mode?: number;
        createFolders?: boolean;
      }
    | string
  >,
): Promise<{ archivePath: string; destDir: string }> {
  const tempDir = await fs.mkdtemp(
    path.join(os.tmpdir(), 'test-archive-test-'),
  );
  cleanupDirs.push(tempDir);
  const archivePath = path.join(tempDir, 'plugin.zip');
  const destDir = path.join(tempDir, 'extracted');
  const zip = new JSZip();
  for (const [name, value] of Object.entries(files)) {
    const entry = typeof value === 'string' ? { content: value } : value;
    zip.file(name, entry.content, {
      createFolders: entry.createFolders ?? true,
      unixPermissions: entry.symlink ? 0o120777 : (entry.mode ?? 0o100644),
    });
  }
  await fs.writeFile(
    archivePath,
    await zip.generateAsync({
      type: 'nodebuffer',
      platform: 'UNIX',
      compression: 'DEFLATE',
    }),
  );
  return { archivePath, destDir };
}

afterEach(async () => {
  await Promise.all(
    cleanupDirs
      .splice(0)
      .map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

describe('extractArchiveSafely', () => {
  // 【補足】正常系: 通常ファイル・空ディレクトリが展開され、実行ビット（0o755）も保持されること。
  it('extracts regular files and empty directories', async () => {
    const { archivePath, destDir } = await makeArchive({
      'plugin/bin/run': { content: '#!/bin/sh\necho ok\n', mode: 0o100755 },
      'plugin/empty/': '',
    });
    await extractArchiveSafely(archivePath, destDir);
    expect(
      await fs.readFile(path.join(destDir, 'plugin/bin/run'), 'utf8'),
    ).toBe('#!/bin/sh\necho ok\n');
    expect(
      (await fs.stat(path.join(destDir, 'plugin/empty'))).isDirectory(),
    ).toBe(true);
    if (process.platform !== 'win32') {
      expect(
        (await fs.stat(path.join(destDir, 'plugin/bin/run'))).mode & 0o111,
      ).toBe(0o111);
    }
  });

  // 【補足】Zip Slip 対策: 展開先の外を指すエントリ名は拒否し、何も展開しない（destDir すら作らない）。
  it('rejects entry paths outside the extraction root', async () => {
    const { archivePath, destDir } = await makeArchive({
      '../outside.txt': 'unsafe',
    });
    await expect(extractArchiveSafely(archivePath, destDir)).rejects.toThrow();
    await expect(fs.stat(destDir)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  // 【補足】上限 5000 件を 1 件超える ZIP を、展開を始める前に拒否すること。
  it('enforces the entry count limit before extraction', async () => {
    const { archivePath, destDir } = await makeArchive(
      Object.fromEntries(
        Array.from({ length: 5001 }, (_, i) => [`file-${i}`, '']),
      ),
    );
    await expect(extractArchiveSafely(archivePath, destDir)).rejects.toThrow(
      'too many entries',
    );
    await expect(fs.stat(destDir)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  // 【補足】ZIP の中央ディレクトリ（central directory）ヘッダー（シグネチャ 50 4B 01 02）の
  // オフセット +24 は「展開後サイズ」フィールド。そこを 251MiB に書き換え、上限 250MiB を超える
  // 申告サイズの ZIP を展開前に拒否できるかを確認する（実データを巨大にせずに ZIP 爆弾を模擬）。
  it('enforces the total uncompressed size limit before extraction', async () => {
    const { archivePath, destDir } = await makeArchive({
      'large.txt': 'small',
    });
    const archive = await fs.readFile(archivePath);
    const central = archive.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    archive.writeUInt32LE(251 * 1024 * 1024, central + 24);
    await fs.writeFile(archivePath, archive);
    await expect(extractArchiveSafely(archivePath, destDir)).rejects.toThrow(
      'too large when decompressed',
    );
    await expect(fs.stat(destDir)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  // 【補足】リンク先パスが 4096 バイトを超えるシンボリックリンクは拒否する（異常な入力の排除）。
  it('rejects oversized symlink targets before extraction', async () => {
    const { archivePath, destDir } = await makeArchive({
      link: { content: 'a'.repeat(4097), symlink: true },
    });
    await expect(
      extractArchiveSafely(archivePath, destDir, {
        symlinkPolicy: 'allow-contained',
      }),
    ).rejects.toThrow('symlink target is too large');
    await expect(fs.stat(destDir)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  // 【補足】展開後サイズを 1 バイトと偽った ZIP。申告値だけを信用せず、実際の展開量が申告を
  // 超えた時点で失敗させること（申告値チェックをすり抜ける ZIP 爆弾対策）。
  it('rejects a compressed entry that expands beyond its declared size', async () => {
    const { archivePath, destDir } = await makeArchive({
      'file.txt': 'a'.repeat(4096),
    });
    const archive = await fs.readFile(archivePath);
    const central = archive.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    archive.writeUInt32LE(1, central + 24);
    await fs.writeFile(archivePath, archive);
    await expect(extractArchiveSafely(archivePath, destDir)).rejects.toThrow();
  });

  // 【補足】ここから allow-contained（展開先内に収まるリンクのみ許可）ポリシーでのテスト。
  // リンク → リンク → 実ファイル の連鎖や、ディレクトリへのリンクが、ZIP 内の並び順に関係なく
  // 正しく作られ、リンク経由で中身を読めること。
  it.skipIf(process.platform === 'win32')(
    'keeps internal file link chains and directory links regardless of entry order',
    async () => {
      const { archivePath, destDir } = await makeArchive({
        'plugin/second': { content: 'first', symlink: true },
        'plugin/first': { content: 'assets/file.txt', symlink: true },
        'plugin/static': { content: 'assets', symlink: true },
        'plugin/assets/file.txt': 'safe',
      });
      await extractArchiveSafely(archivePath, destDir, {
        symlinkPolicy: 'allow-contained',
      });
      expect(
        await fs.readFile(path.join(destDir, 'plugin/second'), 'utf8'),
      ).toBe('safe');
      expect(
        await fs.readFile(path.join(destDir, 'plugin/static/file.txt'), 'utf8'),
      ).toBe('safe');
    },
  );

  // 【補足】b のリンク先 'a/../../outside.txt' は文字列上は内側に見えるが、a 自体が '../../other' への
  // リンクなので、実際に解決すると展開先の外に出る。途中のリンクまで解決して判定していることを確認し、
  // 外部ファイル outside.txt が書き換わらないことも確認する。
  it.skipIf(process.platform === 'win32')(
    'rejects a target that escapes only after resolving an intermediate link',
    async () => {
      const { archivePath, destDir } = await makeArchive({
        'other/file.txt': 'safe',
        'plugin/deep/a': { content: '../../other', symlink: true },
        'plugin/deep/b': { content: 'a/../../outside.txt', symlink: true },
      });
      const outside = path.join(path.dirname(destDir), 'outside.txt');
      await fs.writeFile(outside, 'original');
      await expect(
        extractArchiveSafely(archivePath, destDir, {
          symlinkPolicy: 'allow-contained',
        }),
      ).rejects.toThrow('outside the containment root');
      await expect(
        fs.lstat(path.join(destDir, 'plugin/deep/b')),
      ).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await fs.readFile(outside, 'utf8')).toBe('original');
    },
  );

  // 【補足】先に作られたディレクトリリンク lnk → sub を通る 'plugin/lnk/through.txt' は、
  // リンク先の実ディレクトリ（plugin/sub/）に書き込まれること。
  it.skipIf(process.platform === 'win32')(
    'extracts a file under an earlier internal directory symlink',
    async () => {
      const { archivePath, destDir } = await makeArchive({
        'plugin/sub/real.txt': 'original',
        'plugin/lnk': { content: 'sub', symlink: true },
        'plugin/lnk/through.txt': {
          content: 'through content',
          createFolders: false,
        },
      });

      await extractArchiveSafely(archivePath, destDir, {
        symlinkPolicy: 'allow-contained',
      });

      const link = path.join(destDir, 'plugin/lnk');
      expect(await fs.readlink(link)).toBe('sub');
      expect(
        await fs.readFile(path.join(destDir, 'plugin/sub/through.txt'), 'utf8'),
      ).toBe('through content');
    },
  );

  // 【補足】リンク経由のパスが既存ファイルと同じ実体を指す場合、上書きせず EEXIST で失敗すること
  // （排他的作成フラグで開いている）。元のファイル内容が保たれることも確認する。
  it.skipIf(process.platform === 'win32')(
    'does not overwrite a file when an internal directory link leads to the same path',
    async () => {
      const { archivePath, destDir } = await makeArchive({
        'plugin/sub/existing.txt': 'original',
        'plugin/lnk': { content: 'sub', symlink: true },
        'plugin/lnk/existing.txt': {
          content: 'replacement',
          createFolders: false,
        },
      });

      await expect(
        extractArchiveSafely(archivePath, destDir, {
          symlinkPolicy: 'allow-contained',
        }),
      ).rejects.toMatchObject({ code: 'EEXIST', syscall: 'open' });
      expect(
        await fs.readFile(
          path.join(destDir, 'plugin/sub/existing.txt'),
          'utf8',
        ),
      ).toBe('original');
    },
  );

  // 【補足】リンクと同名のディレクトリエントリ 'plugin/lnk/' があっても、既存のリンクを
  // ディレクトリとして受け入れ、エラーにしないこと。
  it.skipIf(process.platform === 'win32')(
    'accepts a directory record for an earlier internal directory link',
    async () => {
      const { archivePath, destDir } = await makeArchive({
        'plugin/sub/real.txt': 'original',
        'plugin/lnk': { content: 'sub', symlink: true },
        'plugin/lnk/': { content: '', createFolders: false },
        'plugin/lnk/through.txt': 'through content',
      });
      await extractArchiveSafely(archivePath, destDir, {
        symlinkPolicy: 'allow-contained',
      });
      expect(await fs.readlink(path.join(destDir, 'plugin/lnk'))).toBe('sub');
      expect(
        await fs.readFile(path.join(destDir, 'plugin/sub/through.txt'), 'utf8'),
      ).toBe('through content');
    },
  );

  // 【補足】大文字小文字を区別しないファイルシステム（macOS の既定など）では 'LNK' と 'lnk' が同じになる。
  // 'PLUGIN.ZIP' でアクセスできるかで実行環境の区別有無を判定し、それに応じた書き込み先を期待する。
  it.skipIf(process.platform === 'win32')(
    'matches archive link names using the filesystem case rules',
    async () => {
      const { archivePath, destDir } = await makeArchive({
        'plugin/sub/real.txt': 'original',
        'plugin/lnk': { content: 'sub', symlink: true },
        'plugin/LNK/through.txt': {
          content: 'through content',
          createFolders: false,
        },
      });
      const caseInsensitive = await fs
        .access(path.join(path.dirname(archivePath), 'PLUGIN.ZIP'))
        .then(
          () => true,
          () => false,
        );
      await extractArchiveSafely(archivePath, destDir, {
        symlinkPolicy: 'allow-contained',
      });
      expect(await fs.readlink(path.join(destDir, 'plugin/lnk'))).toBe('sub');
      const actualParent = caseInsensitive ? 'sub' : 'LNK';
      expect(
        await fs.readFile(
          path.join(destDir, 'plugin', actualParent, 'through.txt'),
          'utf8',
        ),
      ).toBe('through content');
    },
  );

  // 【補足】パス中に複数のリンク（lnk → sub、sub/alias → ../other）がある場合、それぞれを順に解決して
  // 最終的な実ディレクトリ plugin/other/ に書き込むこと。
  it.skipIf(process.platform === 'win32')(
    'resolves each checked internal directory link in a file path',
    async () => {
      const { archivePath, destDir } = await makeArchive({
        'plugin/sub/real.txt': 'original',
        'plugin/other/real.txt': 'original',
        'plugin/sub/alias': { content: '../other', symlink: true },
        'plugin/lnk': { content: 'sub', symlink: true },
        'plugin/lnk/alias/through.txt': {
          content: 'through content',
          createFolders: false,
        },
      });
      await extractArchiveSafely(archivePath, destDir, {
        symlinkPolicy: 'allow-contained',
      });
      expect(
        await fs.readFile(
          path.join(destDir, 'plugin/other/through.txt'),
          'utf8',
        ),
      ).toBe('through content');
    },
  );

  // 【補足】リンク経由のパスに新たなリンクを作る場合も、実ディレクトリ側（plugin/sub/second）に作られること。
  it.skipIf(process.platform === 'win32')(
    'creates a link under the real directory of an earlier link',
    async () => {
      const { archivePath, destDir } = await makeArchive({
        'plugin/sub/target.txt': 'original',
        'plugin/lnk': { content: 'sub', symlink: true },
        'plugin/lnk/second': {
          content: 'target.txt',
          symlink: true,
          createFolders: false,
        },
      });
      await extractArchiveSafely(archivePath, destDir, {
        symlinkPolicy: 'allow-contained',
      });
      expect(await fs.readlink(path.join(destDir, 'plugin/lnk'))).toBe('sub');
      expect(await fs.readlink(path.join(destDir, 'plugin/sub/second'))).toBe(
        'target.txt',
      );
    },
  );

  // 【補足】ファイルを先に置いた後で、同じパスをディレクトリリンクとして宣言する順序は拒否する。
  // 既存ファイルが移動・上書きされず、リンク先に file.txt が現れないことを確認する。
  it('rejects a directory symlink declared after a file under that path', async () => {
    const { archivePath, destDir } = await makeArchive({
      'plugin/real/keep.txt': 'original',
      'plugin/alias/file.txt': { content: 'unmoved', createFolders: false },
      'plugin/alias': { content: 'real', symlink: true },
    });
    await expect(
      extractArchiveSafely(archivePath, destDir, {
        symlinkPolicy: 'allow-contained',
      }),
    ).rejects.toThrow();
    expect(
      await fs.readFile(path.join(destDir, 'plugin/real/keep.txt'), 'utf8'),
    ).toBe('original');
    await expect(
      fs.stat(path.join(destDir, 'plugin/real/file.txt')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  // 【補足】展開先にあらかじめ外部へのディレクトリリンクが置かれていても、それを辿って
  // 外部にディレクトリを作らないこと（'not a real directory' で拒否）。
  it.skipIf(process.platform === 'win32')(
    'does not create directories through a pre-existing destination directory link',
    async () => {
      const { archivePath, destDir } = await makeArchive({
        'nested/new/file.txt': 'unsafe',
      });
      const outsideDir = path.join(path.dirname(destDir), 'outside');
      await fs.mkdir(outsideDir);
      await fs.mkdir(destDir);
      await fs.symlink(outsideDir, path.join(destDir, 'nested'));
      await expect(extractArchiveSafely(archivePath, destDir)).rejects.toThrow(
        'not a real directory',
      );
      expect(await fs.readdir(outsideDir)).toEqual([]);
    },
  );

  // 【補足】同名エントリの重複を悪用し、「外を指すリンク b を作った後に、同じ名前 b でファイルを書く」攻撃。
  // リンクを辿って外部ファイルを上書きしないことを確認する。
  it.skipIf(process.platform === 'win32')(
    'does not overwrite an outside file through a duplicate symlink entry',
    async () => {
      const { archivePath, destDir } = await makeArchive({
        'plugin/a': { content: '.', symlink: true },
        'plugin/b': { content: 'a/../../outside.txt', symlink: true },
        'plugin/c': 'overwritten',
      });
      // JSZip replaces duplicate names. Rename the last entry in both ZIP
      // headers to exercise a file written through an earlier symlink.
      //
      // 日本語
      // JSZip は同名エントリを置き換えてしまう（重複エントリを作れない）。そこで最後のエントリ名を
      // ZIP の両方のヘッダー（ローカルヘッダーと中央ディレクトリ）でバイナリ上書きして 'plugin/b' に変え、
      // 先に作られたシンボリックリンク b を通してファイルが書き込まれる状況を再現する。
      // 【補足】'plugin/c' と 'plugin/b' は同じ長さなので、バイト列を書き換えても ZIP 構造は壊れない。
      const archive = await fs.readFile(archivePath);
      for (
        let offset = archive.indexOf('plugin/c');
        offset !== -1;
        offset = archive.indexOf('plugin/c', offset + 1)
      ) {
        archive.write('plugin/b', offset);
      }
      await fs.writeFile(archivePath, archive);
      const outside = path.join(path.dirname(destDir), 'outside.txt');
      await fs.writeFile(outside, 'original');

      await expect(
        extractArchiveSafely(archivePath, destDir, {
          symlinkPolicy: 'allow-contained',
        }),
      ).rejects.toThrow();
      expect(await fs.readFile(outside, 'utf8')).toBe('original');
    },
  );

  // 【補足】展開先にあらかじめ置かれた外部向けファイルリンクを辿って書き込まないこと。
  it.skipIf(process.platform === 'win32')(
    'does not write through a pre-existing destination symlink',
    async () => {
      const { archivePath, destDir } = await makeArchive({
        'file.txt': 'overwritten',
      });
      const outside = path.join(path.dirname(destDir), 'outside.txt');
      await fs.writeFile(outside, 'original');
      await fs.mkdir(destDir);
      await fs.symlink(outside, path.join(destDir, 'file.txt'));

      await expect(
        extractArchiveSafely(archivePath, destDir),
      ).rejects.toThrow();
      expect(await fs.readFile(outside, 'utf8')).toBe('original');
    },
  );

  // 【補足】既定のポリシーではシンボリックリンクを一切許可せず、展開前に拒否すること（安全側の既定値）。
  it('rejects symlinks by default before extracting anything', async () => {
    const { archivePath, destDir } = await makeArchive({
      'plugin/CLAUDE.md': '# Instructions',
      'plugin/AGENTS.md': { content: 'CLAUDE.md', symlink: true },
    });

    await expect(extractArchiveSafely(archivePath, destDir)).rejects.toThrow(
      'archive contains a symlink (plugin/AGENTS.md)',
    );
    await expect(fs.stat(destDir)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  // 【補足】allow-contained を明示すれば、内部を指す相対リンク（AGENTS.md → CLAUDE.md）はリンクのまま保持されること。
  it.skipIf(process.platform === 'win32')(
    'keeps a valid internal relative symlink when explicitly allowed',
    async () => {
      const { archivePath, destDir } = await makeArchive({
        'plugin/CLAUDE.md': '# Instructions',
        'plugin/AGENTS.md': { content: 'CLAUDE.md', symlink: true },
      });

      await extractArchiveSafely(archivePath, destDir, {
        symlinkPolicy: 'allow-contained',
      });

      const linkPath = path.join(destDir, 'plugin', 'AGENTS.md');
      expect((await fs.lstat(linkPath)).isSymbolicLink()).toBe(true);
      expect(await fs.readlink(linkPath)).toBe('CLAUDE.md');
      expect(await fs.readFile(linkPath, 'utf8')).toBe('# Instructions');
    },
  );

  // 【補足】外部を指すリンク先の各種表記（相対の遡り、POSIX / Windows の絶対パス、ドライブ相対、UNC、
  // バックスラッシュ区切りの遡り）を、OS に関係なくすべて展開前に拒否すること。
  it.each([
    ['relative traversal', '../../../outside'],
    ['POSIX absolute path', '/etc/passwd'],
    ['Windows absolute path', 'C:\\Windows\\system.ini'],
    ['Windows drive-relative path', 'C:outside'],
    ['Windows UNC path', '\\\\server\\share\\outside'],
    ['Windows relative traversal', '..\\..\\..\\outside'],
  ])('rejects a %s symlink before extraction', async (_label, target) => {
    const { archivePath, destDir } = await makeArchive({
      'plugin/skills/link': { content: target, symlink: true },
    });

    await expect(
      extractArchiveSafely(archivePath, destDir, {
        symlinkPolicy: 'allow-contained',
      }),
    ).rejects.toThrow('symlink points outside the archive');
    await expect(fs.stat(destDir)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  // 【補足】リンク先が存在しない（壊れた）リンクは、展開後の検査で拒否すること。
  it.skipIf(process.platform === 'win32')(
    'rejects a broken internal symlink after extraction',
    async () => {
      const { archivePath, destDir } = await makeArchive({
        'plugin/AGENTS.md': { content: 'missing.md', symlink: true },
      });

      await expect(
        extractArchiveSafely(archivePath, destDir, {
          symlinkPolicy: 'allow-contained',
        }),
      ).rejects.toThrow('broken or cyclic symlink');
    },
  );

  // 【補足】祖先ディレクトリを指すリンク（'..'）は、辿ると無限ループになるため循環として拒否すること。
  it.skipIf(process.platform === 'win32')(
    'rejects a directory symlink that recurses into its ancestor',
    async () => {
      const { archivePath, destDir } = await makeArchive({
        'plugin/skills/hello.md': '# Hello',
        'plugin/skills/back': { content: '..', symlink: true },
      });

      await expect(
        extractArchiveSafely(archivePath, destDir, {
          symlinkPolicy: 'allow-contained',
        }),
      ).rejects.toThrow('cyclic directory symlink');
    },
  );
});

// 【補足】展開済みディレクトリに対するリンク検査単体のテスト。プラグインルート（ZIP 内のラッパーフォルダ）
// を基準に、その外（兄弟ファイル）を指すリンクを拒否すること。
describe.skipIf(process.platform === 'win32')('assertContainedSymlinks', () => {
  it('rejects links that escape a resolved plugin wrapper root', async () => {
    const tempDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'test-plugin-root-test-'),
    );
    cleanupDirs.push(tempDir);
    const pluginRoot = path.join(tempDir, 'plugin');
    await fs.mkdir(pluginRoot);
    await fs.writeFile(path.join(tempDir, 'sibling.md'), 'outside plugin');
    await fs.symlink('../sibling.md', path.join(pluginRoot, 'AGENTS.md'));

    await expect(assertContainedSymlinks(pluginRoot)).rejects.toThrow(
      'symlink points outside the containment root',
    );
  });
});
