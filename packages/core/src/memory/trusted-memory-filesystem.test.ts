/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  listTrustedMemoryMarkdownFiles,
  resolveTrustedMemoryFile,
  resolveTrustedMemoryRoot,
} from './trusted-memory-filesystem.js';

// 【補足】このファイルの役割: ./trusted-memory-filesystem.ts（メモリ保存ディレクトリを「信頼できる起点
// （trusted anchor）」の内側に閉じ込めて安全に読むための補助関数群）のテスト。
// 本体は structured-scan.ts・store.ts・forget.ts などから呼ばれる。ここでは一時ディレクトリ tempDir を
// anchor とし、その直下の projects/ を「スコープディレクトリ」に見立てて、シンボリックリンク
// （symlink）で境界の外へ抜けるパスを拒否し、境界内に留まる別名（alias）は許可することを検証する。
// Windows ではディレクトリの symlink に管理者権限が要るため、代わりに 'junction' を使っている。

describe('trusted memory filesystem', () => {
  let tempDir: string;

  // 【補足】テストごとに新しい一時ディレクトリを作り、終了時に削除する（テスト間の干渉を防ぐ）。
  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'trusted-memory-'));
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  // 【補足】projects/alias → projects/canonical のように、同じ projects/ 内の別プロジェクトを指す
  // symlink 経由でもメモリルートを解決・列挙できることを確認する。返るパスは実体（realpath）側で、
  // 索引ファイル MEMORY.md は列挙対象から除外される（第 3 引数）。
  it('reads a shared project store through a sibling project alias', async () => {
    const projectsRoot = path.join(tempDir, 'projects');
    const canonicalProject = path.join(projectsRoot, 'canonical');
    const memoryRoot = path.join(canonicalProject, 'memory');
    const alias = path.join(projectsRoot, 'alias');
    await fs.mkdir(path.join(memoryRoot, 'reference'), { recursive: true });
    await fs.writeFile(
      path.join(memoryRoot, 'reference', 'note.md'),
      'shared memory',
      'utf-8',
    );
    await fs.symlink(
      canonicalProject,
      alias,
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    const aliasedMemoryRoot = path.join(alias, 'memory');

    await expect(
      resolveTrustedMemoryRoot(aliasedMemoryRoot, tempDir),
    ).resolves.toBe(await fs.realpath(memoryRoot));
    await expect(
      listTrustedMemoryMarkdownFiles(aliasedMemoryRoot, tempDir, 'MEMORY.md'),
    ).resolves.toEqual([
      {
        relativePath: 'reference/note.md',
        resolvedPath: await fs.realpath(
          path.join(memoryRoot, 'reference', 'note.md'),
        ),
      },
    ]);
  });

  // 【補足】projects/alias が projects/ の外（tempDir/outside）を指す場合は、
  // 「trusted boundary の外に解決される」として例外で拒否されることを確認する。
  it('rejects a project alias that escapes the shared projects directory', async () => {
    const projectsRoot = path.join(tempDir, 'projects');
    const outsideProject = path.join(tempDir, 'outside');
    const alias = path.join(projectsRoot, 'alias');
    await fs.mkdir(path.join(outsideProject, 'memory'), { recursive: true });
    await fs.mkdir(projectsRoot, { recursive: true });
    await fs.symlink(
      outsideProject,
      alias,
      process.platform === 'win32' ? 'junction' : 'dir',
    );

    await expect(
      resolveTrustedMemoryRoot(path.join(alias, 'memory'), tempDir),
    ).rejects.toThrow('Memory root resolves outside its trusted boundary');
  });

  // 【補足】projects/ ディレクトリ自体が anchor（tempDir）の外を指す symlink の場合も拒否されること。
  // try/finally で anchor 外に作った一時ディレクトリを確実に後片付けする。
  it('rejects a shared projects directory that resolves outside the anchor', async () => {
    const outsideProjects = await fs.mkdtemp(
      path.join(os.tmpdir(), 'outside-projects-'),
    );
    try {
      const canonicalProject = path.join(outsideProjects, 'canonical');
      await fs.mkdir(path.join(canonicalProject, 'memory'), {
        recursive: true,
      });
      await fs.symlink(
        outsideProjects,
        path.join(tempDir, 'projects'),
        process.platform === 'win32' ? 'junction' : 'dir',
      );

      await expect(
        resolveTrustedMemoryRoot(
          path.join(tempDir, 'projects', 'canonical', 'memory'),
          tempDir,
        ),
      ).rejects.toThrow('Memory root resolves outside its trusted boundary');
    } finally {
      await fs.rm(outsideProjects, { recursive: true, force: true });
    }
  });

  // 【補足】逆に projects/ が anchor 内の別ディレクトリ（shared-projects/）を指す symlink なら許可される。
  // 前のテストと対で、「anchor 内に留まる移設」は正当な構成として扱うことを確認する。
  it('accepts a shared projects directory relocated within the anchor', async () => {
    const sharedProjects = path.join(tempDir, 'shared-projects');
    const memoryRoot = path.join(sharedProjects, 'canonical', 'memory');
    await fs.mkdir(memoryRoot, { recursive: true });
    await fs.symlink(
      sharedProjects,
      path.join(tempDir, 'projects'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );

    await expect(
      resolveTrustedMemoryRoot(
        path.join(tempDir, 'projects', 'canonical', 'memory'),
        tempDir,
      ),
    ).resolves.toBe(await fs.realpath(memoryRoot));
  });

  // 【補足】it.runIf(条件) は条件が真のときだけ実行するテスト（Windows ではバックスラッシュが
  // パス区切りなので対象外）。POSIX ではファイル名に `\` を含められるため、列挙で得た relativePath を
  // resolveTrustedMemoryFile に渡すと同じ実パスに戻る（区切り文字として誤変換しない）ことを確認する。
  it.runIf(process.platform !== 'win32')(
    'round-trips a POSIX filename containing a backslash',
    async () => {
      const memoryRoot = path.join(tempDir, 'memory');
      const filename = 'a\\b.md';
      await fs.mkdir(memoryRoot);
      await fs.writeFile(path.join(memoryRoot, filename), 'memory', 'utf-8');

      const [listed] = await listTrustedMemoryMarkdownFiles(
        memoryRoot,
        tempDir,
        'MEMORY.md',
      );

      expect(listed?.relativePath).toBe(filename);
      await expect(
        resolveTrustedMemoryFile(memoryRoot, tempDir, listed!.relativePath),
      ).resolves.toBe(listed!.resolvedPath);
    },
  );

  // 【補足】chmod 0 で読めなくしたサブディレクトリがあっても列挙全体は失敗せず、読めるファイルだけを
  // 返すことを確認する。finally で権限を戻すのは、afterEach の削除が失敗しないようにするため。
  it.runIf(process.platform !== 'win32')(
    'skips an unreadable child directory during traversal',
    async () => {
      const memoryRoot = path.join(tempDir, 'memory');
      const unreadable = path.join(memoryRoot, 'unreadable');
      await fs.mkdir(unreadable, { recursive: true });
      await fs.writeFile(path.join(memoryRoot, 'good.md'), 'good', 'utf-8');
      await fs.chmod(unreadable, 0);

      try {
        await expect(
          listTrustedMemoryMarkdownFiles(memoryRoot, tempDir, 'MEMORY.md'),
        ).resolves.toEqual([
          {
            relativePath: 'good.md',
            resolvedPath: await fs.realpath(path.join(memoryRoot, 'good.md')),
          },
        ]);
      } finally {
        await fs.chmod(unreadable, 0o700);
      }
    },
  );
});
