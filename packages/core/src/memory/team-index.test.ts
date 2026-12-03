/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  rebuildTeamAutoMemoryIndex,
  TeamMemoryRootSecurityError,
} from './indexer.js';
import {
  clearAutoMemoryRootCache,
  getTeamAutoMemoryIndexPath,
  getTeamAutoMemoryRoot,
  TEAM_AUTO_MEMORY_DIRNAME,
} from './paths.js';

// 【補足】このファイルの役割: ./indexer.ts の rebuildTeamAutoMemoryIndex()（チームメモリ配下の各メモリ
// ファイルの front matter から索引 MEMORY.md を生成して書き込む関数）のテスト。
// 本体は packages/core/src/config/config.ts の refreshHierarchicalMemory() などから呼ばれ、
// TeamMemoryRootSecurityError を受けた場合は git 同期（add/commit/push）を止める。
// 検証の観点: (1) 索引の内容と決定的な並び順、(2) 同じ説明の重複エントリの集約、
// (3) symlink でリポジトリ外へ書き込ませない安全性、(4) 内容が同じなら書き直さない最適化。

describe('rebuildTeamAutoMemoryIndex', () => {
  let projectRoot: string;

  // 【補足】チームメモリ配下に YAML front matter（name / description / type）付きのメモリファイルを作るヘルパー。
  const writeMemory = (rel: string, name: string, description: string) => {
    const file = path.join(getTeamAutoMemoryRoot(projectRoot), rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      `---\nname: ${name}\ndescription: ${description}\ntype: feedback\n---\nbody`,
    );
  };

  beforeEach(() => {
    clearAutoMemoryRootCache();
    projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-team-index-'));
    fs.mkdirSync(path.join(projectRoot, '.git'));
  });

  afterEach(() => {
    clearAutoMemoryRootCache();
    fs.rmSync(projectRoot, { recursive: true, force: true });
  });

  // 【補足】チームメモリディレクトリが無ければ null を返し、ディレクトリを勝手に作らないこと。
  it('returns null and does not create the dir when team memory is absent', async () => {
    expect(await rebuildTeamAutoMemoryIndex(projectRoot)).toBeNull();
    expect(fs.existsSync(getTeamAutoMemoryRoot(projectRoot))).toBe(false);
  });

  // 【補足】各ファイルから `- [name](相対パス) — description` 形式の行を生成し、MEMORY.md に書き込むこと。
  it('generates the index from saved files and writes MEMORY.md', async () => {
    writeMemory('feedback/a.md', 'Alpha', 'desc A');
    writeMemory('feedback/b.md', 'Bravo', 'desc B');

    const content = await rebuildTeamAutoMemoryIndex(projectRoot);

    expect(content).toContain('- [Alpha](feedback/a.md) — desc A');
    expect(content).toContain('- [Bravo](feedback/b.md) — desc B');
    // The index is written to disk, not just returned.
    // （索引は返すだけでなくディスクにも書き込まれる。）
    expect(
      fs.readFileSync(getTeamAutoMemoryIndexPath(projectRoot), 'utf-8'),
    ).toBe(content);
    // The index file never indexes itself.
    // （索引ファイルは自分自身を索引に載せない。）
    expect(content).not.toContain('MEMORY.md');
  });

  it('orders entries by path (deterministic), not by mtime', async () => {
    // a.md written first (older mtime), b.md second — an mtime-desc sort would
    // put b before a; the path sort must keep a before b on every machine.
    // （a.md を先に（古い mtime で）、b.md を後に書く。mtime 降順で並べると b が a より前になるが、
    // パス順ならどのマシンでも a が b より前になる。）
    // 【補足】索引はコミットされ共有されるので、マシンごとに並びが変わると無意味な差分が出てしまう。
    writeMemory('feedback/a.md', 'Alpha', 'desc A');
    writeMemory('feedback/b.md', 'Bravo', 'desc B');

    const content = (await rebuildTeamAutoMemoryIndex(projectRoot)) ?? '';
    expect(content.indexOf('Alpha')).toBeLessThan(content.indexOf('Bravo'));
  });

  it('collapses entries with the same description into one line', async () => {
    // Two users save the same shared fact in their own subtrees.
    // （2 人のユーザーが同じ共有知識をそれぞれのサブツリーに保存した状況。説明は大文字小文字・句点だけが違う。）
    writeMemory(
      'alice/feedback/db.md',
      'Use real DB',
      'Integration tests hit a real database.',
    );
    writeMemory(
      'bob/feedback/db.md',
      'Real database',
      'integration tests hit a real database',
    );

    const content = (await rebuildTeamAutoMemoryIndex(projectRoot)) ?? '';
    // One canonical line (alice sorts first by path), the other listed as "also".
    // （代表となる 1 行（パス順で先の alice）に集約し、もう一方は "also" として併記される。）
    expect(content).toContain('(also: bob/feedback/db.md)');
    // bob's line is not emitted as its own separate entry.
    // （bob の行は独立したエントリとしては出力されない。）
    expect(content).not.toContain('- [Real database]');
    // The primary entry survives.
    // （代表エントリは残る。）
    expect(content).toContain('[Use real DB](alice/feedback/db.md)');
  });

  // 【補足】説明が異なるエントリは集約しないこと。
  it('does not group entries with distinct descriptions', async () => {
    writeMemory('feedback/a.md', 'Alpha', 'first fact');
    writeMemory('feedback/b.md', 'Bravo', 'second fact');

    const content = (await rebuildTeamAutoMemoryIndex(projectRoot)) ?? '';
    expect(content).not.toContain('(also:');
    expect(content).toContain('[Alpha](feedback/a.md)');
    expect(content).toContain('[Bravo](feedback/b.md)');
  });

  it('never groups empty descriptions', async () => {
    writeMemory('feedback/a.md', 'Alpha', '');
    writeMemory('feedback/b.md', 'Bravo', '');

    const content = (await rebuildTeamAutoMemoryIndex(projectRoot)) ?? '';
    // Both kept as their own lines, no "also" collapsing.
    // （どちらも独立した行として残り、"also" への集約は行われない。）
    // 【補足】空の説明同士を「同じ」とみなすと無関係なメモリがまとめられてしまうため。
    expect(content).not.toContain('(also:');
    expect(content).toContain('[Alpha](feedback/a.md)');
    expect(content).toContain('[Bravo](feedback/b.md)');
  });

  it('refuses to write through a symlinked team root (no write outside the repo)', async () => {
    // A committed `.qwen/team-memory -> /elsewhere` symlink would otherwise
    // redirect the generated index outside the repo with no approval.
    // （コミットされた `.qwen/team-memory -> /elsewhere` という symlink があると、生成した索引が
    // 承認なしにリポジトリ外へ書き込まれてしまう。）
    // 【補足】悪意あるリポジトリを clone しただけで任意の場所に書き込まれる攻撃を想定している。
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-outside-'));
    try {
      const teamRoot = getTeamAutoMemoryRoot(projectRoot);
      fs.mkdirSync(path.dirname(teamRoot), { recursive: true });
      fs.symlinkSync(outside, teamRoot, 'dir');

      // A typed SECURITY rejection (not a plain Error): the sync gate keys off
      // this class to block git add/commit/push of an escaping root.
      // （型付きの SECURITY 拒否（ただの Error ではない）: 同期ゲートはこのクラスで判定して、
      // 外へ抜けるルートの git add/commit/push をブロックする。）
      await expect(
        rebuildTeamAutoMemoryIndex(projectRoot),
      ).rejects.toBeInstanceOf(TeamMemoryRootSecurityError);
      await expect(rebuildTeamAutoMemoryIndex(projectRoot)).rejects.toThrow(
        /symlink/,
      );
      // Nothing was written into the symlink target.
      // （symlink の先には何も書き込まれていない。）
      expect(fs.existsSync(path.join(outside, 'MEMORY.md'))).toBe(false);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('rejects a PARENT-component symlink that escapes the repo (no write outside)', async () => {
    // `.qwen` itself is a symlink to an outside dir, with a real `team-memory`
    // dir at the target. lstat(teamRoot) only inspects the LEAF (a real dir) and
    // would pass — the realpath whole-path check must still reject the escape.
    //
    // 日本語
    // `.qwen` 自体が外部ディレクトリへの symlink で、リンク先には本物の `team-memory` ディレクトリがある。
    // lstat(teamRoot) は末端（LEAF、本物のディレクトリ）しか調べないので通過してしまう。realpath による
    // パス全体の検査で、それでもこの脱出を拒否しなければならない。
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-outside-'));
    try {
      fs.mkdirSync(path.join(outside, TEAM_AUTO_MEMORY_DIRNAME));
      const teamRoot = getTeamAutoMemoryRoot(projectRoot);
      const qwenDir = path.dirname(teamRoot); // <repo>/.qwen （リポジトリ直下の .qwen）
      fs.symlinkSync(outside, qwenDir, 'dir');

      // The leaf resolves to a real (non-symlink) directory outside the repo,
      // so the existing leaf-only guard does NOT fire.
      // （末端はリポジトリ外の本物の（symlink でない）ディレクトリに解決されるので、既存の末端だけを
      // 見るガードは発動しない。）
      expect(fs.existsSync(teamRoot)).toBe(true);
      expect(fs.lstatSync(teamRoot).isSymbolicLink()).toBe(false);

      // Same typed SECURITY rejection for a parent-component symlink escape.
      // （親コンポーネントの symlink による脱出でも、同じ型付きの SECURITY 拒否になる。）
      await expect(
        rebuildTeamAutoMemoryIndex(projectRoot),
      ).rejects.toBeInstanceOf(TeamMemoryRootSecurityError);
      await expect(rebuildTeamAutoMemoryIndex(projectRoot)).rejects.toThrow(
        /outside the repository/,
      );
      // Nothing was scanned or written into the escaped target.
      // （脱出先では何も走査・書き込みされていない。）
      expect(
        fs.existsSync(
          path.join(outside, TEAM_AUTO_MEMORY_DIRNAME, 'MEMORY.md'),
        ),
      ).toBe(false);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('replaces a symlinked MEMORY.md instead of writing through it', async () => {
    // MEMORY.md pre-placed as a symlink to an outside file: noFollow must
    // replace the link with the regular index, leaving the target untouched.
    // （MEMORY.md が外部ファイルへの symlink として事前に置かれている。noFollow（リンクを辿らない書き込み）
    // により、リンクを通常の索引ファイルで置き換え、リンク先には手を付けないこと。）
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-outside-'));
    try {
      writeMemory('feedback/a.md', 'Alpha', 'desc A');
      const target = path.join(outside, 'secret.md');
      fs.writeFileSync(target, 'SENTINEL — must not be overwritten');
      const indexPath = getTeamAutoMemoryIndexPath(projectRoot);
      fs.symlinkSync(target, indexPath, 'file');

      const content = (await rebuildTeamAutoMemoryIndex(projectRoot)) ?? '';

      // The outside target is untouched, and MEMORY.md is now a real file.
      // （外部のリンク先は変更されておらず、MEMORY.md は通常のファイルになっている。）
      expect(fs.readFileSync(target, 'utf-8')).toBe(
        'SENTINEL — must not be overwritten',
      );
      expect(fs.lstatSync(indexPath).isSymbolicLink()).toBe(false);
      expect(fs.readFileSync(indexPath, 'utf-8')).toBe(content);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  // 【補足】生成結果が既存とバイト単位で同一なら書き直さないこと（mtime で確認）。無駄な書き込みは
  // ファイル監視や git の差分検出を不要に発火させるため。
  it('skips the rewrite when the generated index is byte-identical', async () => {
    writeMemory('feedback/a.md', 'Alpha', 'desc A');
    const first = await rebuildTeamAutoMemoryIndex(projectRoot);
    const indexPath = getTeamAutoMemoryIndexPath(projectRoot);

    // Backdate the file so a real rewrite would visibly bump the mtime.
    // （ファイルの日時を過去にずらし、本当に書き直されれば mtime がはっきり進むようにする。）
    const past = new Date(Date.now() - 60_000);
    fs.utimesSync(indexPath, past, past);
    const mtimeBefore = fs.statSync(indexPath).mtimeMs;

    const second = await rebuildTeamAutoMemoryIndex(projectRoot);
    expect(second).toBe(first);
    // Unchanged mtime proves no no-op write happened.
    // （mtime が変わらないことで、無意味な書き込みが起きていないことを確認できる。）
    expect(fs.statSync(indexPath).mtimeMs).toBe(mtimeBefore);

    // A real change still rewrites (mtime moves forward).
    // （実際に変更があれば書き直される（mtime が進む）。）
    writeMemory('feedback/b.md', 'Bravo', 'desc B');
    await rebuildTeamAutoMemoryIndex(projectRoot);
    expect(fs.statSync(indexPath).mtimeMs).toBeGreaterThan(mtimeBefore);
  });
});
